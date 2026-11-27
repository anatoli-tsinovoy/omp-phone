import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";

const DEFAULT_EXECUTABLE = "termux-accessibility";
const COMMAND_TIMEOUT_MS = 30_000;
const MAX_STDOUT_BYTES = 64 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const MAX_DIAGNOSTIC_CHARS = 512;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

interface CommandResult {
  stdout: Buffer;
  stderr: Buffer;
}

function invalidOutput(message: string): Error {
  return new Error(`Invalid output from accessibility bridge: ${message}`);
}

function checkCoordinate(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > 2_147_483_647) {
    throw new RangeError(`${name} must be an integer from 0 to 2147483647`);
  }
}

function checkDuration(value: number): void {
  if (!Number.isInteger(value) || value < 1 || value > 60_000) {
    throw new RangeError("durationMs must be an integer from 1 to 60000");
  }
}

function errorDetail(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "message" in value) {
    const message = value.message;
    if (typeof message === "string" && message.trim()) return message;
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function structuredError(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  if ("error" in value && value.error !== undefined && value.error !== null && value.error !== "") {
    return errorDetail(value.error);
  }
  if (
    ("success" in value && value.success === false) ||
    ("ok" in value && value.ok === false) ||
    ("status" in value && typeof value.status === "string" && value.status.toLowerCase() === "error")
  ) {
    return "message" in value && typeof value.message === "string" && value.message.trim()
      ? value.message
      : "bridge reported failure";
  }
}

function jsonError(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return;
  try {
    return structuredError(JSON.parse(trimmed));
  } catch {
    return;
  }
}

function decodeUtf8(data: Buffer, description: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    throw invalidOutput(`${description} is not valid UTF-8`);
  }
}

function checkStructuredErrors(stdout: string, stderr: string): void {
  const detail = jsonError(stdout) ?? jsonError(stderr);
  if (detail !== undefined) throw new Error(`Accessibility service error: ${detail}`);
}

function diagnosticText(data: Buffer, truncated: boolean): string {
  const text = data.toString("utf8").trim();
  const clipped = text.length > MAX_DIAGNOSTIC_CHARS
    ? `${text.slice(0, MAX_DIAGNOSTIC_CHARS)}…`
    : text;
  return `${clipped}${truncated ? "… (truncated)" : ""}`;
}

function startError(executable: string, cause: Error): Error {
  if ("code" in cause && cause.code === "ENOENT") {
    return new Error(`Accessibility executable "${executable}" was not found on PATH`);
  }
  return new Error(`Could not start accessibility executable "${executable}": ${cause.message}`);
}

function abortError(writeAction: boolean): Error {
  const message = writeAction
    ? "Accessibility write request was aborted; the Android action may already have been dispatched"
    : "Accessibility command was aborted";
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

export class PhoneBridge {
  constructor(private readonly executable = DEFAULT_EXECUTABLE) {
    if (!executable) throw new TypeError("executable must not be empty");
  }

  async dump(displayId: number, signal?: AbortSignal): Promise<string> {
    checkCoordinate("displayId", displayId);
    const result = await this.run(["dump", String(displayId)], signal);
    const stdout = decodeUtf8(result.stdout, "dump output");
    const stderr = result.stderr.toString("utf8");
    checkStructuredErrors(stdout, stderr);
    const content = stdout.replace(/^\uFEFF/, "");
    if (!content.trimStart().startsWith("<") || !content.trimEnd().endsWith(">")) {
      throw invalidOutput("dump expected XML");
    }
    return content;
  }

  async displaySize(
    displayId: number,
    signal?: AbortSignal,
  ): Promise<{ width: number; height: number }> {
    checkCoordinate("displayId", displayId);
    const result = await this.run(["list-displays"], signal);
    const stdout = decodeUtf8(result.stdout, "list-displays output");
    checkStructuredErrors(stdout, result.stderr.toString("utf8"));
    let displays: unknown;
    try {
      displays = JSON.parse(stdout);
    } catch {
      throw invalidOutput("list-displays expected a JSON array");
    }
    if (!Array.isArray(displays)) {
      throw invalidOutput("list-displays expected a JSON array");
    }
    let match: unknown;
    let matches = 0;
    for (const display of displays) {
      if (
        display &&
        typeof display === "object" &&
        !Array.isArray(display) &&
        "id" in display &&
        display.id === displayId
      ) {
        match = display;
        matches++;
      }
    }
    if (
      matches !== 1 ||
      !match ||
      typeof match !== "object" ||
      Array.isArray(match) ||
      !("width" in match) ||
      !("height" in match)
    ) {
      throw invalidOutput(`list-displays expected exactly one display with id ${displayId}`);
    }
    const width = match.width;
    const height = match.height;
    if (
      typeof width !== "number" ||
      !Number.isSafeInteger(width) ||
      width <= 0 ||
      typeof height !== "number" ||
      !Number.isSafeInteger(height) ||
      height <= 0
    ) {
      throw invalidOutput(`display ${displayId} must have positive safe-integer width and height`);
    }
    return { width, height };
  }

  async screenshot(
    displayId: number,
    signal?: AbortSignal,
  ): Promise<{ data: string; width: number; height: number }> {
    checkCoordinate("displayId", displayId);
    const result = await this.run(["screenshot", String(displayId)], signal);
    checkStructuredErrors("", result.stderr.toString("utf8"));
    const png = result.stdout;
    if (png.length < 33 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) {
      throw invalidOutput("screenshot was not a complete PNG header");
    }
    if (png.readUInt32BE(8) !== 13 || png.toString("ascii", 12, 16) !== "IHDR") {
      throw invalidOutput("screenshot PNG has an invalid IHDR chunk");
    }
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    if (width === 0 || height === 0 || width > 0x7fffffff || height > 0x7fffffff) {
      throw invalidOutput("screenshot PNG has invalid native dimensions");
    }
    return { data: png.toString("base64"), width, height };
  }

  async tap(
    displayId: number,
    x: number,
    y: number,
    durationMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    checkCoordinate("displayId", displayId);
    checkCoordinate("x", x);
    checkCoordinate("y", y);
    checkDuration(durationMs);
    const result = await this.run(
      ["click", String(x), String(y), String(displayId), String(durationMs)],
      signal,
    );
    this.requireSuccessJson(result, "tap");
  }

  async swipe(
    displayId: number,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    durationMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    checkCoordinate("displayId", displayId);
    checkCoordinate("x1", x1);
    checkCoordinate("y1", y1);
    checkCoordinate("x2", x2);
    checkCoordinate("y2", y2);
    checkDuration(durationMs);
    const result = await this.run(
      [
        "swipe",
        String(x1),
        String(y1),
        String(x2),
        String(y2),
        String(displayId),
        String(durationMs),
      ],
      signal,
    );
    this.requireSuccessJson(result, "swipe");
  }

  async type(text: string, signal?: AbortSignal): Promise<void> {
    if (typeof text !== "string" || text.length === 0 || text.includes("\0")) {
      throw new TypeError("text must be a non-empty string without NUL characters");
    }
    const result = await this.run(["type", text], signal);
    this.requireBlankOutput(result, "type");
  }

  async global(action: "back" | "home" | "recents", signal?: AbortSignal): Promise<void> {
    if (action !== "back" && action !== "home" && action !== "recents") {
      throw new TypeError("action must be back, home, or recents");
    }
    const result = await this.run(["global-action", action], signal);
    this.requireBlankOutput(result, "global action");
  }

  private requireSuccessJson(result: CommandResult, operation: string): void {
    const stdout = decodeUtf8(result.stdout, `${operation} output`);
    const stderr = result.stderr.toString("utf8");
    checkStructuredErrors(stdout, stderr);
    let response: unknown;
    try {
      response = JSON.parse(stdout);
    } catch {
      throw invalidOutput(`${operation} expected JSON with success:true`);
    }
    if (
      !response ||
      typeof response !== "object" ||
      Array.isArray(response) ||
      !("success" in response) || response.success !== true
    ) {
      throw invalidOutput(`${operation} expected a JSON object with success:true`);
    }
  }

  private requireBlankOutput(result: CommandResult, operation: string): void {
    const stdout = decodeUtf8(result.stdout, `${operation} output`);
    const stderr = result.stderr.toString("utf8");
    checkStructuredErrors(stdout, stderr);
    if (stdout.trim() || stderr.trim()) {
      throw invalidOutput(`${operation} expected blank output`);
    }
  }

  private run(args: string[], signal?: AbortSignal): Promise<CommandResult> {
    const writeAction = ["click", "swipe", "type", "global-action"].includes(args[0]);
    if (signal?.aborted) return Promise.reject(abortError(writeAction));

    const { promise, resolve, reject } = Promise.withResolvers<CommandResult>();
    const child = spawn(this.executable, args, {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutSize = 0;
    let stderrSize = 0;
    let stderrTruncated = false;
    let failure: Error | undefined;
    let settled = false;
    let timeout: NodeJS.Timeout | undefined;
    let killTimeout: NodeJS.Timeout | undefined;

    const cleanup = (): void => {
      clearTimeout(timeout);
      clearTimeout(killTimeout);
      signal?.removeEventListener("abort", onAbort);
    };
    const settleFailure = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const terminate = (): void => {
      try {
        child.kill("SIGTERM");
      } catch {
        // The close event or escalation timer completes termination.
      }
      killTimeout = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // The child may already have exited.
        }
        // Descendants can keep the pipes open after the bridge process exits.
        child.stdout.destroy();
        child.stderr.destroy();
        if (failure) settleFailure(failure);
      }, 500);
    };
    const failAndTerminate = (error: Error): void => {
      if (failure || settled) return;
      failure = error;
      terminate();
    };
    const onAbort = (): void => failAndTerminate(abortError(writeAction));

    child.stdout.on("data", (chunk: Buffer) => {
      if (failure || settled) return;
      if (stdoutSize + chunk.length > MAX_STDOUT_BYTES) {
        failAndTerminate(invalidOutput(`stdout exceeded ${MAX_STDOUT_BYTES} bytes`));
        return;
      }
      stdoutSize += chunk.length;
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (settled) return;
      const keep = Math.min(chunk.length, MAX_STDERR_BYTES - stderrSize);
      if (keep > 0) {
        stderrChunks.push(chunk.subarray(0, keep));
        stderrSize += keep;
      }
      if (keep < chunk.length) stderrTruncated = true;
    });
    child.once("error", (cause: Error) => {
      const error = startError(this.executable, cause);
      if (child.pid === undefined) settleFailure(error);
      else failAndTerminate(error);
    });
    child.once("close", (code: number | null, signalName: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (failure) {
        reject(failure);
        return;
      }
      const stdout = Buffer.concat(stdoutChunks, stdoutSize);
      const stderr = Buffer.concat(stderrChunks, stderrSize);
      if (code !== 0) {
        const diagnostic = diagnosticText(stderr, stderrTruncated);
        const detail = diagnostic || diagnosticText(stdout, false);
        const status = code === null ? `signal ${signalName ?? "unknown"}` : `exit code ${code}`;
        reject(
          new Error(
            `Accessibility service failed (${status})${detail ? `: ${detail}` : ""}`,
          ),
        );
        return;
      }
      resolve({ stdout, stderr });
    });

    signal?.addEventListener("abort", onAbort, { once: true });
    timeout = setTimeout(() => {
      const message = writeAction
        ? `Accessibility write request timed out after ${COMMAND_TIMEOUT_MS} ms; the Android action may already have been dispatched`
        : `Accessibility command timed out after ${COMMAND_TIMEOUT_MS} ms`;
      failAndTerminate(new Error(message));
    }, COMMAND_TIMEOUT_MS);
    return promise;
  }
}
