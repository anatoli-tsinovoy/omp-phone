import { expect, spyOn, test } from "bun:test";
import { createRequire } from "node:module";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { PhoneBridge } from "../src/bridge.ts";
import phone from "../src/index.ts";

// Load the SDK's schema runtime without importing OMP's CLI and native dependencies.
const requireFromSdk = createRequire(import.meta.resolve("@oh-my-pi/pi-coding-agent"));
const { z } = requireFromSdk("@oh-my-pi/omptype/zod");

interface CapturedTool {
	name: string;
	parameters: { parse(input: unknown): unknown };
	execute(id: string, params: unknown, signal: undefined, update: undefined, ctx: ExtensionContext): Promise<{ details: unknown }>;
}

test("uses structured observations and accepts harmless filler on a system action", async () => {
	const tools = new Map<string, CapturedTool>();
	const commands = new Map<string, { handler(args: string, ctx: ExtensionContext): Promise<void> }>();
	let active: string[] = [];
	const api = {
		zod: z,
		registerTool: (tool: CapturedTool) => tools.set(tool.name, tool),
		registerCommand: (name: string, command: { handler(args: string, ctx: ExtensionContext): Promise<void> }) => commands.set(name, command),
		getActiveTools: () => active,
		setActiveTools: (names: string[]) => { active = names; },
		on() {},
	} as unknown as ExtensionAPI;
	const ctx = {
		agent: { kind: "main" },
		sessionManager: { getSessionId: () => "test" },
		ui: { setStatus() {}, notify() {} },
	} as unknown as ExtensionContext;
	const executable = spyOn(Bun, "which").mockReturnValue("/fake/termux-accessibility");
	const dump = spyOn(PhoneBridge.prototype, "dump").mockResolvedValue(`<hierarchy rotation="0"><node package="app.example" text="Settings" enabled="true" bounds="[0,0][100,200]" /></hierarchy>`);
	const geometry = spyOn(PhoneBridge.prototype, "displaySize").mockResolvedValue({ width: 100, height: 200 });
	const globalAction = spyOn(PhoneBridge.prototype, "global").mockResolvedValue(undefined);
	try {
		await phone(api);
		await commands.get("phone")!.handler("on", ctx);
		const observe = tools.get("phone_observe")!;
		const { details } = await observe.execute("observe", observe.parameters.parse({ screenshot: false }), undefined, undefined, ctx);
		if (!details || typeof details !== "object" || !("observationId" in details) || typeof details.observationId !== "string") {
			throw new Error("Observation ID missing from tool details.");
		}
		const { observationId } = details;
		expect(details).toMatchObject({ packageName: "app.example", nodes: [{ text: "Settings" }] });
		const action = tools.get("phone_action")!;
		await action.execute("action", action.parameters.parse({
			action: "home", observationId,
			x: 0, y: 0, toX: 0, toY: 0, space: "pixels", durationMs: 50, text: "unused",
		}), undefined, undefined, ctx);
		expect(globalAction.mock.calls.map(([name]) => name)).toEqual(["home"]);
	} finally {
		globalAction.mockRestore();
		geometry.mockRestore();
		dump.mockRestore();
		executable.mockRestore();
	}
});
