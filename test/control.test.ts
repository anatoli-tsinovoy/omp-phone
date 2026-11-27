import { describe, expect, it, spyOn } from 'bun:test';
import { PhoneControl, type PhoneControlBridge } from '../src/control';

const makeXml = (packageName = 'com.example.app', label = 'Continue') => `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="${packageName}" content-desc="" clickable="false" enabled="true" scrollable="false" bounds="[0,0][100,200]">
    <node index="0" text="${label}" resource-id="com.example.app:id/continue" class="android.widget.Button" package="${packageName}" content-desc="" clickable="true" enabled="true" scrollable="false" bounds="[10,20][50,60]" />
  </node>
</hierarchy>`;
interface SequenceFixtureNode {
  label: string;
  bounds: [number, number, number, number];
}

function makeSequenceXml(
  nodes: SequenceFixtureNode[],
  packageName = 'com.example.app',
  includeAnchor = true,
): string {
  const anchor = includeAnchor
    ? `<node index="0" text="Ready" resource-id="${packageName}:id/anchor" class="android.widget.TextView" package="${packageName}" content-desc="" clickable="false" enabled="true" bounds="[1,1][9,9]" />`
    : '';
  const children = nodes.map((node, index) =>
    `<node index="${index + 1}" text="${node.label}" resource-id="${packageName}:id/item${index}" class="android.widget.TextView" package="${packageName}" content-desc="" clickable="false" enabled="true" bounds="[${node.bounds[0]},${node.bounds[1]}][${node.bounds[2]},${node.bounds[3]}]" />`
  ).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="${packageName}" content-desc="" clickable="false" enabled="true" bounds="[0,0][100,200]">
    ${anchor}
    ${children}
  </node>
</hierarchy>`;
}


const makeEditXml = (focused = true, enabled = true, password = false) => `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.example.app" content-desc="" clickable="false" enabled="true" scrollable="false" bounds="[0,0][100,200]">
    <node index="0" text="input" resource-id="com.example.app:id/input" class="android.widget.EditText" package="com.example.app" content-desc="" editable="true" focused="${focused}" password="${password}" enabled="${enabled}" bounds="[10,20][90,60]" />
  </node>
</hierarchy>`;

const IMAGE = { data: 'c2NyZWVuc2hvdA==', width: 100, height: 200 };

interface FakeCalls {
  displays: number[];
  dumps: number;
  screenshots: number[];
  taps: Array<{ displayId: number; x: number; y: number; durationMs: number }>;
  swipes: Array<{ displayId: number; x: number; y: number; toX: number; toY: number; durationMs: number }>;
  typed: string[];
  globals: Array<'back' | 'home' | 'recents'>;
}

interface FakeOptions {
  size?: { width: number; height: number };
  screenshot?: () => Promise<{ data: string; width: number; height: number }>;
  dump?: (call: number) => Promise<string> | string;
  tap?: () => Promise<void>;
  swipe?: () => Promise<void>;
}

function makeBridge(options: FakeOptions = {}): { bridge: PhoneControlBridge; calls: FakeCalls } {
  const calls: FakeCalls = {
    displays: [],
    dumps: 0,
    screenshots: [],
    taps: [],
    swipes: [],
    typed: [],
    globals: [],
  };
  const bridge: PhoneControlBridge = {
    displaySize: async (displayId) => {
      calls.displays.push(displayId);
      return options.size ?? { width: 100, height: 200 };
    },
    dump: async (displayId) => {
      calls.dumps++;
      return await options.dump?.(calls.dumps) ?? makeXml();
    },
    screenshot: async (displayId) => {
      calls.screenshots.push(displayId);
      return options.screenshot ? await options.screenshot() : IMAGE;
    },
    tap: async (displayId, x, y, durationMs) => {
      calls.taps.push({ displayId, x, y, durationMs });
      await options.tap?.();
    },
    swipe: async (displayId, x, y, toX, toY, durationMs) => {
      calls.swipes.push({ displayId, x, y, toX, toY, durationMs });
      await options.swipe?.();
    },
    type: async (text) => {
      calls.typed.push(text);
    },
    global: async (action) => {
      calls.globals.push(action);
    },
  };
  return { bridge, calls };
}

describe('PhoneControl', () => {
  it('binds the latest observation to its session and invalidates earlier observations', async () => {
    const { bridge, calls } = makeBridge();
    const control = new PhoneControl(bridge);
    const first = await control.observe('session-a', { screenshot: false });

    await expect(control.act('session-b', { action: 'back', observationId: first.observationId }))
      .rejects.toThrow('different session');
    expect(calls.globals).toHaveLength(0);

    const second = await control.observe('session-a', { screenshot: false });
    await expect(control.act('session-a', { action: 'home', observationId: first.observationId }))
      .rejects.toThrow('stale');
    await control.act('session-a', { action: 'back', observationId: second.observationId });
    expect(calls.globals).toEqual(['back']);
  });

  it('rejects actions if the foreground package or control layout changed', async () => {
    for (const changedXml of [makeXml('com.other.app'), makeXml('com.example.app', 'Continue now')]) {
      let currentXml = makeXml();
      const { bridge, calls } = makeBridge({ dump: () => currentXml });
      const control = new PhoneControl(bridge);
      const observation = await control.observe('session', { screenshot: false });
      currentXml = changedXml;

      await expect(control.act('session', { action: 'tap', observationId: observation.observationId, x: 20, y: 30 }))
        .rejects.toThrow('screen changed');
      expect(calls.taps).toHaveLength(0);
    }
  });

  it('maps normalized coordinates to image pixels and dispatches gestures', async () => {
    const { bridge, calls } = makeBridge({ size: { width: 100, height: 180 } });
    const control = new PhoneControl(bridge);
    const tapObservation = await control.observe('session', {});

    const tapResult = await control.act('session', {
      action: 'tap', observationId: tapObservation.observationId, x: 500, y: 1000, space: 'normalized',
    });
    expect(tapResult).toEqual({ action: 'tap', outcome: 'gesture-completed' });
    expect(calls.taps).toEqual([{ displayId: 0, x: 50, y: 199, durationMs: 50 }]);

    const swipeObservation = await control.observe('session', {});
    const swipeResult = await control.act('session', {
      action: 'swipe', observationId: swipeObservation.observationId,
      x: 0, y: 0, toX: 1000, toY: 1000, space: 'normalized', durationMs: 2000,
    });
    expect(swipeResult).toEqual({ action: 'swipe', outcome: 'gesture-completed' });
    expect(calls.swipes).toEqual([{ displayId: 0, x: 0, y: 0, toX: 99, toY: 199, durationMs: 2000 }]);
  });

  it('falls back to tree dimensions if screenshots fail', async () => {
    const { bridge, calls } = makeBridge({
      size: { width: 320, height: 640 },
      screenshot: async () => { throw new Error('screenshot unavailable'); },
    });
    const control = new PhoneControl(bridge);
    const observation = await control.observe('session', {});

    expect(observation).toMatchObject({
      width: 320,
      height: 640,
      screenshotError: 'screenshot unavailable',
    });
    expect(observation.image).toBeUndefined();
    expect(calls.displays).toEqual([0]);
  });

  it('types only into a focused enabled non-password field on the built-in display', async () => {
    let currentXml = makeEditXml();
    const { bridge, calls } = makeBridge({ dump: () => currentXml });
    const control = new PhoneControl(bridge);
    const observation = await control.observe('session', { screenshot: false });
    await control.act('session', { action: 'type', observationId: observation.observationId, text: 'hello' });
    expect(calls.typed).toEqual(['hello']);

    for (const unsafeXml of [makeEditXml(false), makeEditXml(true, false), makeEditXml(true, true, true)]) {
      currentXml = unsafeXml;
      const unsafeObservation = await control.observe('session', { screenshot: false });
      await expect(control.act('session', {
        action: 'type', observationId: unsafeObservation.observationId, text: 'blocked',
      })).rejects.toThrow('Typing requires a focused, enabled, non-password input field.');
    }
    expect(calls.typed).toEqual(['hello']);

    const externalObservation = await control.observe('session', { displayId: 2, screenshot: false });
    await expect(control.act('session', {
      action: 'back', observationId: externalObservation.observationId,
    })).rejects.toThrow('built-in display');
    await expect(control.act('session', {
      action: 'type', observationId: externalObservation.observationId, text: 'blocked',
    })).rejects.toThrow('built-in display');
  });

  it('consumes an observation when dispatch throws and never retries it', async () => {
    let dispatches = 0;
    const { bridge, calls } = makeBridge({
      tap: async () => {
        dispatches++;
        throw new Error('dispatch failed');
      },
    });
    const control = new PhoneControl(bridge);
    const observation = await control.observe('session', { screenshot: false });
    const action = { action: 'tap' as const, observationId: observation.observationId, x: 20, y: 30 };

    await expect(control.act('session', action)).rejects.toThrow('dispatch failed');
    await expect(control.act('session', action)).rejects.toThrow('No current phone observation');
    expect(dispatches).toBe(1);
    expect(calls.taps).toHaveLength(1);
  });

  it('reset invalidates an observation and an operation already checking it', async () => {
    const { promise: dumpGate, resolve: releaseDump } = Promise.withResolvers<void>();
    let dumpCount = 0;
    const { bridge, calls } = makeBridge({
      dump: async () => {
        dumpCount++;
        if (dumpCount === 2) await dumpGate;
        return makeXml();
      },
    });
    const control = new PhoneControl(bridge);
    const observation = await control.observe('session', { screenshot: false });
    const pending = control.act('session', {
      action: 'tap', observationId: observation.observationId, x: 20, y: 30,
    });
    while (dumpCount < 2) await Promise.resolve();
    control.reset();
    releaseDump();

    await expect(pending).rejects.toThrow('reset');
    await expect(control.act('session', { action: 'back', observationId: observation.observationId }))
      .rejects.toThrow('No current phone observation');
    expect(calls.taps).toHaveLength(0);
  });
});

describe('PhoneControl.sequence', () => {
  it('resolves a moving duplicate label by occurrence within a region', async () => {
    const initial = [
      { label: 'Card', bounds: [10, 20, 20, 30] as [number, number, number, number] },
      { label: 'Card', bounds: [40, 20, 50, 30] as [number, number, number, number] },
      { label: 'Card', bounds: [60, 20, 70, 30] as [number, number, number, number] },
    ];
    const moved = [
      initial[0]!,
      { label: 'Card', bounds: [42, 20, 52, 30] as [number, number, number, number] },
      { label: 'Card', bounds: [62, 20, 72, 30] as [number, number, number, number] },
    ];
    const { bridge, calls } = makeBridge({
      dump: (call) => makeSequenceXml(call <= 2 ? initial : moved),
    });
    const control = new PhoneControl(bridge);
    const observation = await control.observe('session', { screenshot: false });

    const result = await control.sequence('session', {
      observationId: observation.observationId,
      anchor: 'Ready',
      steps: [{
        label: 'Card',
        occurrence: 2,
        within: { left: 35, top: 10, right: 75, bottom: 40 },
      }],
    });

    expect(result).toEqual({ completed: 1, total: 1 });
    expect(calls.taps).toEqual([{ displayId: 0, x: 67, y: 25, durationMs: 50 }]);
  });

  it('dispatches point steps in full screenshot coordinates in order', async () => {
    const { bridge, calls } = makeBridge({ size: { width: 80, height: 160 } });
    const control = new PhoneControl(bridge);
    const observation = await control.observe('session');

    const result = await control.sequence('session', {
      observationId: observation.observationId,
      anchor: 'Continue',
      intervalMs: 0,
      steps: [
        { point: { x: 2, y: 3, space: 'pixels' } },
        { point: { x: 99, y: 180 } },
        { point: { x: 500, y: 250, space: 'normalized' } },
        { point: { x: 1000, y: 1000, space: 'normalized' } },
      ],
    });

    expect(result).toEqual({ completed: 4, total: 4 });
    expect(calls.taps.map(({ x, y }) => [x, y])).toEqual([
      [2, 3],
      [99, 180],
      [50, 50],
      [99, 199],
    ]);
    expect(calls.displays).toHaveLength(5);
    expect(calls.dumps).toBe(6);
  });

  it('prevalidates every point and rejects mixed point selectors before dispatch', async () => {
    const { bridge, calls } = makeBridge();
    const control = new PhoneControl(bridge);
    const observation = await control.observe('session');

    await expect(control.sequence('session', {
      observationId: observation.observationId,
      anchor: 'Continue',
      steps: [
        { point: { x: 1, y: 1 } },
        { point: { x: 100, y: 1 } },
      ],
    })).rejects.toThrow('steps[1].point.x');
    await expect(control.sequence('session', {
      observationId: observation.observationId,
      anchor: 'Continue',
      steps: [
        { point: { x: 1, y: 1 } },
        { point: { x: 2, y: 2 }, label: 'Continue' },
      ],
    })).rejects.toThrow('cannot be combined');

    expect(calls.taps).toHaveLength(0);
    expect(calls.dumps).toBe(2);
  });

  it('rejects point sequences without an initial screenshot', async () => {
    const { bridge, calls } = makeBridge();
    const control = new PhoneControl(bridge);
    const observation = await control.observe('session', { screenshot: false });

    await expect(control.sequence('session', {
      observationId: observation.observationId,
      steps: [{ point: { x: 1, y: 1 } }],
    })).rejects.toThrow('initial screenshot');

    expect(calls.taps).toHaveLength(0);
  });

  it('stops point batches after foreground or AX signature changes despite a surviving anchor', async () => {
    for (const change of ['foreground', 'signature'] as const) {
      const original = makeSequenceXml([]);
      const changed = change === 'foreground'
        ? makeSequenceXml([], 'com.other.app')
        : original.replace('class="android.widget.FrameLayout"', 'class="android.widget.LinearLayout"');
      const { bridge, calls } = makeBridge({
        dump: (call) => call === 4 ? changed : original,
      });
      const control = new PhoneControl(bridge);
      const observation = await control.observe('session');

      const result = await control.sequence('session', {
        observationId: observation.observationId,
        anchor: 'Ready',
        intervalMs: 0,
        steps: [
          { point: { x: 10, y: 10 } },
          { point: { x: 20, y: 20 } },
        ],
      });

      expect(result).toMatchObject({
        completed: 1,
        total: 2,
        stopped: { step: 2, dispatchUncertain: false },
      });
      expect(result.stopped?.reason).toContain(
        change === 'foreground' ? 'foreground package changed' : 'screen changed',
      );
      expect(calls.taps).toHaveLength(1);
    }
  });

 

  it('confirms the next target even when its first bridge sample exceeds the old settling window', async () => {
    let firstTapCompleted = false;
    let clock = 0;
    const nodes: SequenceFixtureNode[] = [
      { label: 'First', bounds: [10, 20, 20, 30] },
      { label: 'Second', bounds: [40, 20, 50, 30] },
    ];
    const { bridge, calls } = makeBridge({
      dump: () => {
        if (!firstTapCompleted) return makeSequenceXml(nodes);
        clock += 1600;
        return makeSequenceXml([{ label: 'Second', bounds: [60, 40, 70, 50] }]);
      },
      tap: async () => { firstTapCompleted = true; },
    });
    const control = new PhoneControl(bridge);
    const observation = await control.observe('session', { screenshot: false });

    const monotonicClock = spyOn(performance, 'now').mockImplementation(() => clock);
    try {
      const result = await control.sequence('session', {
        observationId: observation.observationId,
        anchor: 'Ready',
        intervalMs: 0,
        steps: [{ label: 'First' }, { label: 'Second' }],
      });
      expect(result).toEqual({ completed: 2, total: 2 });
      expect(calls.taps.map(({ x, y }) => [x, y])).toEqual([[15, 25], [65, 45]]);
    } finally {
      monotonicClock.mockRestore();
    }
  });

  it('rejects a display resize between candidate and confirmation without dispatching', async () => {
    const size = { width: 100, height: 200 };
    const xml = makeSequenceXml([{ label: 'Setting', bounds: [10, 20, 30, 40] }]);
    const { bridge, calls } = makeBridge({
      size,
      dump: (call) => {
        if (call === 2) size.height = 190;
        return xml;
      },
    });
    const control = new PhoneControl(bridge);
    const observation = await control.observe('session', { screenshot: false });

    const result = await control.sequence('session', {
      observationId: observation.observationId,
      steps: [{ label: 'Setting' }],
    });

    expect(result).toMatchObject({
      completed: 0,
      stopped: { step: 1, reason: expect.stringContaining('display geometry changed'), dispatchUncertain: false },
    });
    expect(calls.taps).toHaveLength(0);
  });

  it('taps an inset-overlapping label only if its unmodified center is inside the display', async () => {
    const { bridge, calls } = makeBridge({
      dump: () => makeSequenceXml([
        { label: 'Setting', bounds: [10, 186, 30, 208] },
        { label: 'Setting', bounds: [35, 195, 55, 215] },
      ]),
    });
    const control = new PhoneControl(bridge);
    const observation = await control.observe('session', { screenshot: false });

    const result = await control.sequence('session', {
      observationId: observation.observationId,
      steps: [{ label: 'Setting', within: { left: 0, top: 180, right: 100, bottom: 220 } }],
    });

    expect(result).toEqual({ completed: 1, total: 1 });
    expect(calls.taps).toEqual([{ displayId: 0, x: 20, y: 197, durationMs: 50 }]);
  });

  it('stops before sending input if no two fresh samples agree on the tap center', async () => {
    const { bridge, calls } = makeBridge({
      dump: (call) => makeSequenceXml([{ label: 'Moving', bounds: [call, 20, call + 10, 40] }]),
    });
    const control = new PhoneControl(bridge);
    const observation = await control.observe('session', { screenshot: false });

    const result = await control.sequence('session', {
      observationId: observation.observationId,
      anchor: 'Ready',
      steps: [{ label: 'Moving' }],
    });

    expect(result).toEqual({
      completed: 0, total: 1,
      stopped: { step: 1, reason: 'The target did not settle.', dispatchUncertain: false },
    });
    expect(calls.taps).toHaveLength(0);
  });

  it('stops after an anchor or package change without replaying prior steps', async () => {
    const nodes = [
      { label: 'Card', bounds: [10, 20, 20, 30] as [number, number, number, number] },
      { label: 'Card', bounds: [40, 20, 50, 30] as [number, number, number, number] },
    ];
    for (const change of ['package', 'anchor'] as const) {
      const { bridge, calls } = makeBridge({
        dump: (call) => {
          if (call < 4) return makeSequenceXml(nodes);
          return change === 'package'
            ? makeSequenceXml(nodes, 'com.other.app')
            : makeSequenceXml(nodes, 'com.example.app', false);
        },
      });
      const control = new PhoneControl(bridge);
      const observation = await control.observe('session', { screenshot: false });

      const result = await control.sequence('session', {
        observationId: observation.observationId,
        anchor: 'Ready',
        intervalMs: 0,
        steps: [{ label: 'Card', occurrence: 1 }, { label: 'Card', occurrence: 2 }],
      });

      expect(result).toMatchObject({
        completed: 1,
        total: 2,
        stopped: { step: 2, dispatchUncertain: false },
      });
      expect(calls.taps).toHaveLength(1);
    }
  });

  it('does not dispatch an ambiguous target', async () => {
    const nodes = [
      { label: 'Card', bounds: [10, 20, 20, 30] as [number, number, number, number] },
      { label: 'Card', bounds: [40, 20, 50, 30] as [number, number, number, number] },
    ];
    const { bridge, calls } = makeBridge({ dump: () => makeSequenceXml(nodes) });
    const control = new PhoneControl(bridge);
    const observation = await control.observe('session', { screenshot: false });

    const result = await control.sequence('session', {
      observationId: observation.observationId,
      intervalMs: 0,
      steps: [{ label: 'Card' }],
    });

    expect(result).toMatchObject({
      completed: 0,
      total: 1,
      stopped: { step: 1, dispatchUncertain: false, reason: 'The target is ambiguous.' },
    });
    expect(calls.taps).toHaveLength(0);
  });

  it('counts only completed tap callbacks and never retries a failed dispatch', async () => {
    const { bridge, calls } = makeBridge({
      dump: () => makeSequenceXml([{ label: 'Card', bounds: [10, 20, 20, 30] }]),
      tap: async () => { throw new Error('tap failed'); },
    });
    const control = new PhoneControl(bridge);
    const observation = await control.observe('session', { screenshot: false });

    const result = await control.sequence('session', {
      observationId: observation.observationId,
      steps: [{ label: 'Card' }],
    });

    expect(result).toEqual({
      completed: 0,
      total: 1,
      stopped: { step: 1, reason: 'tap failed', dispatchUncertain: true },
    });
    await expect(control.act('session', {
      action: 'back',
      observationId: observation.observationId,
    })).rejects.toThrow('No current phone observation');
    expect(calls.taps).toHaveLength(1);
  });

  it('validates every step before consuming the observation', async () => {
    const { bridge, calls } = makeBridge({
      dump: () => makeSequenceXml([{ label: 'Card', bounds: [10, 20, 20, 30] }]),
    });
    const control = new PhoneControl(bridge);
    const observation = await control.observe('session', { screenshot: false });

    await expect(control.sequence('session', {
      observationId: observation.observationId,
      anchor: 'Ready',
      steps: [{ label: 'Card' }, { label: '' }],
    })).rejects.toThrow('steps[1].label');
    expect(calls.taps).toHaveLength(0);
    await control.act('session', {
      action: 'back',
      observationId: observation.observationId,
    });
  });

  it('keeps minimum interval spacing between tap callbacks', async () => {
    const tapTimes: number[] = [];
    const { bridge } = makeBridge({
      dump: () => makeSequenceXml([
        { label: 'Card', bounds: [10, 20, 20, 30] },
        { label: 'Card', bounds: [40, 20, 50, 30] },
      ]),
      tap: async () => { tapTimes.push(Date.now()); },
    });
    const control = new PhoneControl(bridge);
    const observation = await control.observe('session', { screenshot: false });

    const result = await control.sequence('session', {
      observationId: observation.observationId,
      anchor: 'Ready',
      intervalMs: 120,
      steps: [{ label: 'Card', occurrence: 1 }, { label: 'Card', occurrence: 2 }],
    });

    expect(result).toEqual({ completed: 2, total: 2 });
    expect(tapTimes[1]! - tapTimes[0]!).toBeGreaterThanOrEqual(120);
  });
});
