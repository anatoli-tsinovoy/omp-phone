import { setTimeout as delay } from 'node:timers/promises';
import { PhoneBridge } from './bridge';
import { parseObservation, type ObservedNode } from './observation';

export type PhoneControlBridge = Pick<
  PhoneBridge,
  'displaySize' | 'dump' | 'screenshot' | 'tap' | 'swipe' | 'type' | 'global'
>;

type ObservationBoundAction = { observationId: string };
type GestureSpace = 'pixels' | 'normalized';

export type PhoneAction =
  | (ObservationBoundAction & {
      action: 'tap';
      x: number;
      y: number;
      durationMs?: number;
      space?: GestureSpace;
    })
  | (ObservationBoundAction & {
      action: 'swipe';
      x: number;
      y: number;
      toX: number;
      toY: number;
      durationMs?: number;
      space?: GestureSpace;
    })
  | (ObservationBoundAction & { action: 'type'; text: string })
  | (ObservationBoundAction & { action: 'back' | 'home' | 'recents' });

export interface PhoneObservation {
  observationId: string;
  displayId: number;
  packageName: string;
  nodes: ObservedNode[];
  width: number;
  height: number;
  image?: { data: string; width: number; height: number };
  screenshotError?: string;
}

export interface ObserveRequest {
  displayId?: number;
  screenshot?: boolean;
}

export interface PhoneActionResult {
  action: PhoneAction['action'];
  outcome: 'gesture-completed' | 'dispatched-unverified';
}

export interface PhoneSequenceRegion {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface PhoneTapStep {
  label?: string;
  resourceId?: string;
  occurrence?: number;
  within?: PhoneSequenceRegion;
  point?: { x: number; y: number; space?: 'pixels' | 'normalized' };
}

export interface PhoneSequence {
  observationId: string;
  anchor?: string;
  intervalMs?: number;
  steps: PhoneTapStep[];
}

export interface PhoneSequenceResult {
  completed: number;
  total: number;
  stopped?: {
    step: number;
    reason: string;
    dispatchUncertain: boolean;
  };
}

interface SequenceTarget {
  x: number;
  y: number;
  left: number;
  top: number;
}
interface SequencePoint {
  x: number;
  y: number;
}

interface ValidatedSequence {
  intervalMs: number;
  points: Array<SequencePoint | undefined>;
}

type TargetResolution =
  | { kind: 'target'; target: SequenceTarget }
  | { kind: 'missing' }
  | { kind: 'ambiguous' };

const SEQUENCE_MAX_STEPS = 16;
const SEQUENCE_DEFAULT_INTERVAL_MS = 250;
const SEQUENCE_MAX_INTERVAL_MS = 2000;
const SEQUENCE_MAX_SAMPLES = 4;
const SEQUENCE_SAMPLE_INTERVAL_MS = 80;
const SEQUENCE_BRIDGE_TIMEOUT_MS = 5000;
const OBSERVATION_TTL_MS = 90_000;
const DEFAULT_DISPLAY_ID = 0;

interface SavedObservation {
  observationId: string;
  sessionId: string;
  displayId: number;
  packageName: string;
  signature: string;
  nodes: readonly ObservedNode[];
  width: number;
  height: number;
  displayWidth: number;
  displayHeight: number;
  hasImage: boolean;
  createdAt: number;
}

interface ValidatedAction {
  action: PhoneAction;
  durationMs?: number;
  points?: number[];
}

export class PhoneControl {
  private readonly bridge: PhoneControlBridge;
  private latestObservation: SavedObservation | undefined;
  private operationInProgress = false;
  private revision = 0;

  constructor(bridge: PhoneControlBridge = new PhoneBridge()) {
    this.bridge = bridge;
  }

  async observe(
    sessionId: string,
    request: ObserveRequest = {},
    signal?: AbortSignal,
  ): Promise<PhoneObservation> {
    const revision = this.beginObservation();
    try {
      this.ensureCurrent(revision, signal);
      const displayId = request.displayId ?? DEFAULT_DISPLAY_ID;
      if (!Number.isInteger(displayId) || displayId < 0) {
        throw new Error('displayId must be a non-negative integer.');
      }
      if (request.screenshot !== undefined && typeof request.screenshot !== 'boolean') {
        throw new Error('screenshot must be a boolean.');
      }

      const firstDump = await this.bridge.dump(displayId, signal);
      this.ensureCurrent(revision, signal);
      const parsed = parseObservation(firstDump);

      let image: PhoneObservation['image'];
      let screenshotError: string | undefined;
      if (request.screenshot !== false) {
        try {
          const captured = await this.bridge.screenshot(displayId, signal);
          this.ensureCurrent(revision, signal);
          validateImage(captured);
          image = captured;
        } catch (error) {
          this.ensureCurrent(revision, signal);
          if (error instanceof Error && error.name === 'AbortError') throw error;
          screenshotError = error instanceof Error ? error.message : String(error);
        }

        if (image) {
          const secondDump = await this.bridge.dump(displayId, signal);
          this.ensureCurrent(revision, signal);
          const current = parseObservation(secondDump);
          if (
            current.packageName !== parsed.packageName ||
            current.signature !== parsed.signature
          ) {
            throw new Error('The screen changed while the observation screenshot was being captured.');
          }
        }
      }

      // Display.getSize() can exclude system bars; screenshot pixels are full-display coordinates.
      const displaySize = validateSize(await this.bridge.displaySize(displayId, signal));
      this.ensureCurrent(revision, signal);
      const size = image ?? displaySize;

      const observationId = crypto.randomUUID();
      const result: PhoneObservation = {
        observationId,
        displayId,
        packageName: parsed.packageName,
        nodes: parsed.nodes,
        width: size.width,
        height: size.height,
      };
      if (image) result.image = image;
      if (screenshotError !== undefined) result.screenshotError = screenshotError;

      this.latestObservation = {
        observationId,
        sessionId,
        displayId,
        packageName: parsed.packageName,
        signature: parsed.signature,
        nodes: parsed.nodes,
        width: size.width,
        height: size.height,
        displayWidth: displaySize.width,
        displayHeight: displaySize.height,
        hasImage: image !== undefined,
        createdAt: Date.now(),
      };
      return result;
    } finally {
      this.operationInProgress = false;
    }
  }

  async act(
    sessionId: string,
    request: PhoneAction,
    signal?: AbortSignal,
  ): Promise<PhoneActionResult> {
    const current = this.getLatestObservation(sessionId, request?.observationId);

    const validated = validateAction(request, current);
    this.operationInProgress = true;
    this.latestObservation = undefined;
    const revision = this.revision;
    try {
      this.ensureCurrent(revision, signal);

      const size = validateSize(await this.bridge.displaySize(current.displayId, signal));
      this.ensureCurrent(revision, signal);
      if (size.width !== current.displayWidth || size.height !== current.displayHeight) {
        throw new Error('The display geometry changed; observe the screen again before acting.');
      }

      const dump = await this.bridge.dump(current.displayId, signal);
      this.ensureCurrent(revision, signal);
      const parsed = parseObservation(dump);
      if (parsed.packageName !== current.packageName || parsed.signature !== current.signature) {
        throw new Error('The screen changed; observe the screen again before acting.');
      }

      this.ensureCurrent(revision, signal);
      const action = validated.action;
      switch (action.action) {
        case 'tap': {
          const [x, y] = validated.points!;
          await this.bridge.tap(current.displayId, x, y, validated.durationMs!, signal);
          break;
        }
        case 'swipe': {
          const [x, y, toX, toY] = validated.points!;
          await this.bridge.swipe(current.displayId, x, y, toX, toY, validated.durationMs!, signal);
          break;
        }
        case 'type':
          if (!parsed.nodes.some((node) =>
            node.focused === true && node.enabled && node.editable && node.password !== true
          )) {
            throw new Error('Typing requires a focused, enabled, non-password input field.');
          }
          await this.bridge.type(action.text, signal);
          break;
        case 'back':
        case 'home':
        case 'recents':
          await this.bridge.global(action.action, signal);
          break;
      }
      this.ensureCurrent(revision, signal);
      return {
        action: action.action,
        outcome: action.action === 'tap' || action.action === 'swipe'
          ? 'gesture-completed'
          : 'dispatched-unverified',
      };
    } finally {
      this.operationInProgress = false;
    }
  }

  async sequence(
    sessionId: string,
    request: PhoneSequence,
    signal?: AbortSignal,
  ): Promise<PhoneSequenceResult> {
    const current = this.getLatestObservation(sessionId, request?.observationId);
    const validated = validateSequence(request, current);
    const { anchor, steps } = request;
    if (anchor !== undefined && !hasVisibleSequenceLabel(current.nodes, anchor, current)) {
      throw new Error('The sequence anchor must be visible in the original observation.');
    }

    this.operationInProgress = true;
    this.latestObservation = undefined;
    const revision = this.revision;
    let completed = 0;
    try {
      for (let index = 0; index < steps.length; index++) {
        let dispatchUncertain = false;
        try {
          if (completed && validated.intervalMs) {
            await delay(validated.intervalMs, undefined, { signal });
          }
          const step = steps[index]!;
          const point = validated.points[index];
          let target: SequenceTarget | SequencePoint;
          if (point === undefined) {
            target = await this.resolveStableSequenceTarget(step, current, anchor, revision, signal);
          } else {
            await this.verifyFreshSequenceSurface(current, anchor, revision, signal, true, true);
            target = point;
          }
          this.ensureCurrent(revision, signal);
          dispatchUncertain = true;
          await this.bridge.tap(current.displayId, target.x, target.y, 50, signal);
          completed++;
        } catch (error) {
          return stoppedSequence(completed, steps.length, completed + 1, error, dispatchUncertain);
        }
      }
      return { completed, total: steps.length };
    } finally {
      this.operationInProgress = false;
    }
  }

  private async verifyFreshSequenceSurface(
    observation: SavedObservation,
    anchor: string | undefined,
    revision: number,
    signal: AbortSignal | undefined,
    verifyGeometry: boolean,
    verifySignature: boolean,
  ): Promise<ObservedNode[]> {
    const { displayId, displayWidth, displayHeight, packageName, signature } = observation;
    this.ensureCurrent(revision, signal);
    if (verifyGeometry) {
      const size = validateSize(await readSequenceBridge(
        (readSignal) => this.bridge.displaySize(displayId, readSignal),
        signal,
      ));
      this.ensureCurrent(revision, signal);
      if (size.width !== displayWidth || size.height !== displayHeight) {
        throw new Error('The display geometry changed; observe the screen again before sequencing.');
      }
    }

    const dump = await readSequenceBridge(
      (readSignal) => this.bridge.dump(displayId, readSignal),
      signal,
    );
    this.ensureCurrent(revision, signal);
    const parsed = parseObservation(dump);
    if (parsed.packageName !== packageName) {
      throw new Error('The foreground package changed; observe the screen again before sequencing.');
    }
    if (verifySignature && parsed.signature !== signature) {
      throw new Error('The screen changed; observe the screen again before sequencing.');
    }
    if (anchor !== undefined && !hasVisibleSequenceLabel(parsed.nodes, anchor, observation)) {
      throw new Error('The sequence anchor is no longer visible.');
    }
    return parsed.nodes;
  }

  private async resolveStableSequenceTarget(
    step: PhoneTapStep,
    observation: SavedObservation,
    anchor: string | undefined,
    revision: number,
    signal?: AbortSignal,
  ): Promise<SequenceTarget> {
    let previousTarget: SequenceTarget | undefined;
    let reason = 'The target was not found.';
    for (let sample = 0; sample < SEQUENCE_MAX_SAMPLES; sample++) {
      this.ensureCurrent(revision, signal);
      if (sample > 0) {
        try {
          await delay(SEQUENCE_SAMPLE_INTERVAL_MS, undefined, { signal });
        } catch (error) {
          if (signal?.aborted) {
            throw signal.reason ?? Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
          }
          throw error;
        }
        this.ensureCurrent(revision, signal);
      }

      const nodes = await this.verifyFreshSequenceSurface(
        observation,
        anchor,
        revision,
        signal,
        sample > 0,
        anchor === undefined,
      );
      const target = resolveSequenceTarget(step, nodes, observation);
      if (target.kind === 'target') {
        if (
          previousTarget !== undefined &&
          target.target.x === previousTarget.x &&
          target.target.y === previousTarget.y
        ) {
          return target.target;
        }
        previousTarget = target.target;
        reason = 'The target did not settle.';
      } else {
        previousTarget = undefined;
        reason = target.kind === 'ambiguous'
          ? 'The target is ambiguous.'
          : 'The target was not found.';
      }
    }
    throw new Error(reason);
  }

  reset(): void {
    this.latestObservation = undefined;
    this.revision++;
  }

  private getLatestObservation(sessionId: string, observationId: string | undefined): SavedObservation {
    this.assertAvailable();
    const current = this.latestObservation;
    if (!current) throw new Error('No current phone observation; observe the screen before acting.');
    if (current.createdAt + OBSERVATION_TTL_MS <= Date.now()) {
      this.latestObservation = undefined;
      throw new Error('The phone observation has expired; observe the screen again.');
    }
    if (current.sessionId !== sessionId) throw new Error('The phone observation belongs to a different session.');
    if (observationId !== current.observationId) {
      throw new Error('The phone observation is stale; observe the screen again before acting.');
    }
    return current;
  }

  private beginObservation(): number {
    this.assertAvailable();
    this.operationInProgress = true;
    this.latestObservation = undefined;
    this.revision++;
    return this.revision;
  }

  private assertAvailable(): void {
    if (this.operationInProgress) {
      throw new Error('A phone control operation is already in progress.');
    }
  }

  private ensureCurrent(revision: number, signal?: AbortSignal): void {
    if (revision !== this.revision) {
      throw new Error('The phone control operation was reset.');
    }
    if (signal?.aborted) {
      throw signal.reason ?? Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
    }
  }
}

async function readSequenceBridge<T>(
  read: (signal: AbortSignal) => Promise<T>,
  callerSignal?: AbortSignal,
): Promise<T> {
  const timeoutController = new AbortController();
  const timeout = setTimeout(() => timeoutController.abort(), SEQUENCE_BRIDGE_TIMEOUT_MS);
  const signal = callerSignal
    ? AbortSignal.any([callerSignal, timeoutController.signal])
    : timeoutController.signal;
  const { promise: aborted, reject } = Promise.withResolvers<never>();
  let removeAbortListener = (): void => {};
  const onAbort = (): void => {
    if (callerSignal?.aborted) {
      reject(callerSignal.reason ?? Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }));
    } else {
      reject(new Error('The accessibility bridge read timed out after 5 seconds.'));
    }
  };
  if (signal.aborted) {
    onAbort();
  } else {
    signal.addEventListener('abort', onAbort, { once: true });
    removeAbortListener = () => signal.removeEventListener('abort', onAbort);
  }

  try {
    return await Promise.race([Promise.resolve().then(() => read(signal)), aborted]);
  } catch (error) {
    if (callerSignal?.aborted) {
      throw callerSignal.reason ?? Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
    }
    if (timeoutController.signal.aborted) {
      throw new Error('The accessibility bridge read timed out after 5 seconds.');
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    removeAbortListener();
  }
}

function validateSequence(request: PhoneSequence, observation: SavedObservation): ValidatedSequence {
  if (!Array.isArray(request.steps) || request.steps.length < 1 || request.steps.length > SEQUENCE_MAX_STEPS) {
    throw new Error(`steps must contain 1–${SEQUENCE_MAX_STEPS} taps.`);
  }
  if (request.anchor !== undefined && !isSequenceLabel(request.anchor)) {
    throw new Error('anchor must be a nonempty label of at most 256 characters.');
  }
  if (request.steps.length > 1 && request.anchor === undefined) {
    throw new Error('Multi-step sequences require an anchor label.');
  }
  const intervalMs = request.intervalMs ?? SEQUENCE_DEFAULT_INTERVAL_MS;
  if (!Number.isInteger(intervalMs) || intervalMs < 0 || intervalMs > SEQUENCE_MAX_INTERVAL_MS) {
    throw new Error(`intervalMs must be an integer between 0 and ${SEQUENCE_MAX_INTERVAL_MS}.`);
  }
  const points: Array<SequencePoint | undefined> = [];
  for (let i = 0; i < request.steps.length; i++) {
    const step = request.steps[i];
    if (!step || typeof step !== 'object') {
      throw new Error(`steps[${i}] must specify label, resourceId, or a point.`);
    }
    if (Object.hasOwn(step, 'point')) {
      if (
        Object.hasOwn(step, 'label') ||
        Object.hasOwn(step, 'resourceId') ||
        Object.hasOwn(step, 'occurrence') ||
        Object.hasOwn(step, 'within')
      ) {
        throw new Error(`steps[${i}].point cannot be combined with label, resourceId, occurrence, or within.`);
      }
      if (!observation.hasImage) {
        throw new Error('Point-based sequence steps require an initial screenshot.');
      }
      const point = step.point;
      if (!point || typeof point !== 'object') {
        throw new Error(`steps[${i}].point must contain integer x and y coordinates.`);
      }
      const space = point.space === undefined ? 'pixels' : point.space;
      if (space !== 'pixels' && space !== 'normalized') {
        throw new Error(`steps[${i}].point.space must be 'pixels' or 'normalized'.`);
      }
      points.push({
        x: mapGestureCoordinate(
          point.x,
          observation.width,
          space,
          observation.hasImage,
          `steps[${i}].point.x`,
          'the initial screenshot bounds',
        ),
        y: mapGestureCoordinate(
          point.y,
          observation.height,
          space,
          observation.hasImage,
          `steps[${i}].point.y`,
          'the initial screenshot bounds',
        ),
      });
      continue;
    }
    points.push(undefined);
    if (step.label === undefined && step.resourceId === undefined) {
      throw new Error(`steps[${i}] must specify label, resourceId, or a point.`);
    }
    if (step.label !== undefined && !isSequenceLabel(step.label)) {
      throw new Error(`steps[${i}].label must be a nonempty label of at most 256 characters.`);
    }
    if (step.resourceId !== undefined && !isSequenceLabel(step.resourceId)) {
      throw new Error(`steps[${i}].resourceId must be a nonempty ID of at most 256 characters.`);
    }
    if (step.occurrence !== undefined && (!Number.isSafeInteger(step.occurrence) || step.occurrence < 1)) {
      throw new Error(`steps[${i}].occurrence must be a positive one-based integer.`);
    }
    if (step.within !== undefined) {
      const { left, top, right, bottom } = step.within;
      if (
        !Number.isInteger(left) ||
        !Number.isInteger(top) ||
        !Number.isInteger(right) ||
        !Number.isInteger(bottom) ||
        right <= left ||
        bottom <= top ||
        left >= observation.displayWidth ||
        top >= observation.displayHeight ||
        right <= 0 ||
        bottom <= 0
      ) {
        throw new Error(`steps[${i}].within must be a valid rectangle that overlaps the observed display.`);
      }
    }
  }
  return { intervalMs, points };
}

function mapGestureCoordinate(
  point: number,
  dimension: number,
  space: GestureSpace,
  hasImage: boolean,
  axis: string,
  boundsDescription: string,
): number {
  if (!Number.isInteger(point)) throw new Error(`${axis} must be an integer.`);
  if (space === 'normalized') {
    if (!hasImage) {
      throw new Error('Normalized coordinates require an observation screenshot.');
    }
    if (point < 0 || point > 1000) {
      throw new Error(`${axis} must be between 0 and 1000 for normalized coordinates.`);
    }
    return Math.round((point * (dimension - 1)) / 1000);
  }
  if (point < 0 || point >= dimension) {
    throw new Error(`${axis} must be within ${boundsDescription}.`);
  }
  return point;
}

function isSequenceLabel(value: string): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

function hasVisibleSequenceLabel(
  nodes: readonly ObservedNode[],
  label: string,
  observation: SavedObservation,
): boolean {
  return nodes.some((node) =>
    isAccessibleSequenceNode(node, observation) &&
    (node.text === label || node.description === label)
  );
}

function isAccessibleSequenceNode(node: ObservedNode, observation: SavedObservation): boolean {
  const [left, top, right, bottom] = node.bounds;
  return node.enabled &&
    node.password !== true &&
    Number.isInteger(left) &&
    Number.isInteger(top) &&
    Number.isInteger(right) &&
    Number.isInteger(bottom) &&
    right > left &&
    bottom > top &&
    left < observation.displayWidth &&
    top < observation.displayHeight &&
    right > 0 &&
    bottom > 0;
}

function isUsableSequenceNode(node: ObservedNode, observation: SavedObservation): boolean {
  if (!isAccessibleSequenceNode(node, observation)) return false;
  const [left, top, right, bottom] = node.bounds;
  const centerX = (left + right) / 2;
  const centerY = (top + bottom) / 2;
  return centerX >= 0 &&
    centerY >= 0 &&
    centerX < observation.displayWidth &&
    centerY < observation.displayHeight;
}

function resolveSequenceTarget(
  step: PhoneTapStep,
  nodes: ObservedNode[],
  observation: SavedObservation,
): TargetResolution {
  const targetsByPoint = new Map<string, SequenceTarget>();
  for (const node of nodes) {
    if (!isUsableSequenceNode(node, observation)) continue;
    if (
      step.label !== undefined &&
      node.text !== step.label &&
      node.description !== step.label
    ) {
      continue;
    }
    if (step.resourceId !== undefined && node.resourceId !== step.resourceId) continue;

    const [left, top, right, bottom] = node.bounds;
    const centerX = (left + right) / 2;
    const centerY = (top + bottom) / 2;
    if (
      step.within !== undefined &&
      (
        centerX < step.within.left ||
        centerX > step.within.right ||
        centerY < step.within.top ||
        centerY > step.within.bottom
      )
    ) {
      continue;
    }
    const target: SequenceTarget = {
      x: Math.floor(centerX),
      y: Math.floor(centerY),
      left,
      top,
    };
    const pointKey = `${target.x},${target.y}`;
    const previous = targetsByPoint.get(pointKey);
    if (!previous || compareSequenceTargets(target, previous) < 0) {
      targetsByPoint.set(pointKey, target);
    }
  }

  const targets = [...targetsByPoint.values()];
  if (step.occurrence !== undefined) {
    const target = targets.sort(compareSequenceTargets)[step.occurrence - 1];
    return target ? { kind: 'target', target } : { kind: 'missing' };
  }
  if (targets.length === 0) return { kind: 'missing' };
  return targets.length === 1
    ? { kind: 'target', target: targets[0]! }
    : { kind: 'ambiguous' };
}

function compareSequenceTargets(left: SequenceTarget, right: SequenceTarget): number {
  return left.top - right.top ||
    left.left - right.left ||
    left.y - right.y ||
    left.x - right.x;
}

function stoppedSequence(
  completed: number,
  total: number,
  step: number,
  error: unknown,
  dispatchUncertain: boolean,
): PhoneSequenceResult {
  return {
    completed,
    total,
    stopped: {
      step,
      reason: sanitizeSequenceReason(error),
      dispatchUncertain,
    },
  };
}

function sanitizeSequenceReason(error: unknown): string {
  const detail = error instanceof Error
    ? error.message
    : typeof error === 'string'
    ? error
    : 'The sequence stopped.';
  const sanitized = detail.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!sanitized) return 'The sequence stopped.';
  return sanitized.length > 512 ? `${sanitized.slice(0, 511)}…` : sanitized;
}

function validateAction(request: PhoneAction, observation: SavedObservation): ValidatedAction {
  if (!request || typeof request !== 'object' || typeof request.observationId !== 'string') {
    throw new Error('A valid observationId is required.');
  }

  const action = request.action;
  const allowedKeys: Record<PhoneAction['action'], string[]> = {
    tap: ['observationId', 'action', 'x', 'y', 'durationMs', 'space'],
    swipe: ['observationId', 'action', 'x', 'y', 'toX', 'toY', 'durationMs', 'space'],
    type: ['observationId', 'action', 'text'],
    back: ['observationId', 'action'],
    home: ['observationId', 'action'],
    recents: ['observationId', 'action'],
  };
  if (!Object.hasOwn(allowedKeys, action)) throw new Error('Unsupported phone action.');
  for (const key of Object.keys(request)) {
    if (!allowedKeys[action].includes(key)) {
      throw new Error(`Unexpected argument for ${action}: ${key}.`);
    }
  }
  if (
    (action === 'type' || action === 'back' || action === 'home' || action === 'recents') &&
    observation.displayId !== DEFAULT_DISPLAY_ID
  ) {
    throw new Error('Typing and global actions are limited to the built-in display (displayId 0).');
  }

  if (action === 'tap' || action === 'swipe') {
    const space = request.space ?? 'pixels';
    if (space !== 'pixels' && space !== 'normalized') {
      throw new Error("space must be 'pixels' or 'normalized'.");
    }
    const durationMs = validateDuration(request.durationMs, action === 'tap' ? 50 : 350);
    const inputPoints = action === 'tap'
      ? [request.x, request.y]
      : [request.x, request.y, request.toX, request.toY];
    const axes = action === 'tap' ? ['x', 'y'] : ['x', 'y', 'toX', 'toY'];
    const points = inputPoints.map((point, index) => {
      const dimension = index % 2 === 0 ? observation.width : observation.height;
      return mapGestureCoordinate(
        point,
        dimension,
        space,
        observation.hasImage,
        axes[index]!,
        'the observed display bounds',
      );
    });
    return { action: request, durationMs, points };
  }

  if (action === 'type') {
    const typeAction = request as Extract<PhoneAction, { action: 'type' }>;
    if (typeof typeAction.text !== 'string') throw new Error('text must be a string.');
    if (typeAction.text.includes('\0')) throw new Error('text must not contain NUL characters.');
    return { action: typeAction };
  }

  if (action === 'back' || action === 'home' || action === 'recents') {
    return { action: request as Extract<PhoneAction, { action: 'back' | 'home' | 'recents' }> };
  }
  throw new Error('Unsupported phone action.');
}

function validateDuration(durationMs: number | undefined, defaultValue: number): number {
  if (durationMs === undefined) return defaultValue;
  if (!Number.isInteger(durationMs) || durationMs < 1 || durationMs > 2000) {
    throw new Error('durationMs must be an integer between 1 and 2000.');
  }
  return durationMs;
}

function validateImage(image: { data: string; width: number; height: number }): void {
  if (
    !image || typeof image.data !== 'string' || image.data.length === 0 ||
    !Number.isInteger(image.width) || image.width <= 0 ||
    !Number.isInteger(image.height) || image.height <= 0
  ) {
    throw new Error('The screenshot returned invalid image data or dimensions.');
  }
}

function validateSize(size: { width: number; height: number }): { width: number; height: number } {
  if (
    !size || !Number.isInteger(size.width) || size.width <= 0 ||
    !Number.isInteger(size.height) || size.height <= 0
  ) {
    throw new Error('The bridge returned invalid display dimensions.');
  }
  return size;
}

