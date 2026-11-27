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

const OBSERVATION_TTL_MS = 90_000;
const DEFAULT_DISPLAY_ID = 0;

interface SavedObservation {
  observationId: string;
  sessionId: string;
  displayId: number;
  packageName: string;
  signature: string;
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
    this.assertAvailable();
    const current = this.latestObservation;
    if (!current) throw new Error('No current phone observation; observe the screen before acting.');
    if (current.createdAt + OBSERVATION_TTL_MS <= Date.now()) {
      this.latestObservation = undefined;
      throw new Error('The phone observation has expired; observe the screen again.');
    }
    if (current.sessionId !== sessionId) {
      throw new Error('The phone observation belongs to a different session.');
    }
    if (request?.observationId !== current.observationId) {
      throw new Error('The phone observation is stale; observe the screen again before acting.');
    }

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

  reset(): void {
    this.latestObservation = undefined;
    this.revision++;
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
      if (!Number.isInteger(point)) throw new Error(`${axes[index]} must be an integer.`);
      const dimension = index % 2 === 0 ? observation.width : observation.height;
      if (space === 'normalized') {
        if (!observation.hasImage) {
          throw new Error('Normalized coordinates require an observation screenshot.');
        }
        if (point < 0 || point > 1000) {
          throw new Error(`${axes[index]} must be between 0 and 1000 for normalized coordinates.`);
        }
        return Math.round((point * (dimension - 1)) / 1000);
      }
      if (point < 0 || point >= dimension) {
        throw new Error(`${axes[index]} must be within the observed display bounds.`);
      }
      return point;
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

