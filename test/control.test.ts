import { describe, expect, it } from 'bun:test';
import { PhoneControl, type PhoneControlBridge } from '../src/control';

const makeXml = (packageName = 'com.example.app', label = 'Continue') => `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="${packageName}" content-desc="" clickable="false" enabled="true" scrollable="false" bounds="[0,0][100,200]">
    <node index="0" text="${label}" resource-id="com.example.app:id/continue" class="android.widget.Button" package="${packageName}" content-desc="" clickable="true" enabled="true" scrollable="false" bounds="[10,20][50,60]" />
  </node>
</hierarchy>`;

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
