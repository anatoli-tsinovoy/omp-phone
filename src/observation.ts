import { createHash } from "node:crypto";
import { SaxesParser } from "saxes";

export interface ObservedNode {
  bounds: [left: number, top: number, right: number, bottom: number];
  text: string;
  description: string;
  resourceId: string;
  className: string;
  clickable: boolean;
  editable: boolean;
  scrollable: boolean;
  enabled: boolean;
  checkable?: boolean;
  checked?: boolean;
  focused?: boolean;
  focusable?: boolean;
  longClickable?: boolean;
  password?: boolean;
  selected?: boolean;
}

const MAX_NODES = 500;
const MAX_LABEL_LENGTH = 256;
const MAX_METADATA_LENGTH = 256;
const MAX_COORDINATE = 1_000_000;

interface NodeData {
  bounds?: ObservedNode["bounds"];
  text: string;
  description: string;
  resourceId: string;
  className: string;
  packageName: string;
  clickable: boolean;
  editable: boolean;
  scrollable: boolean;
  enabled: boolean;
  checkable: boolean;
  checked: boolean;
  focused: boolean;
  focusable: boolean;
  longClickable: boolean;
  password: boolean;
  selected: boolean;
}
interface RootSummary {
  bounds?: ObservedNode["bounds"];
  resourceId: string;
  className: string;
}

type Frame =
  | { kind: "hierarchy" }
  | { kind: "node"; passwordBlocked: boolean }
  | { kind: "invalid" };

function clip(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  let end = maxLength;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return value.slice(0, end);
}

function label(value: string, maxLength = MAX_LABEL_LENGTH): string {
  return clip(value.trim(), maxLength);
}

function attribute(attrs: Record<string, string>, name: string): string {
  return attrs[name] ?? "";
}

function flag(attrs: Record<string, string>, name: string): boolean {
  return attrs[name] === "true";
}

function parseBounds(value: string): ObservedNode["bounds"] | undefined {
  const match = /^\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]\s*\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]$/.exec(value);
  if (!match) return undefined;

  const left = Number(match[1]);
  const top = Number(match[2]);
  const right = Number(match[3]);
  const bottom = Number(match[4]);
  const coordinates = [left, top, right, bottom];
  if (coordinates.some((coordinate) =>
    !Number.isSafeInteger(coordinate) || Math.abs(coordinate) > MAX_COORDINATE)) {
    return undefined;
  }
  if (right <= left || bottom <= top || right <= 0 || bottom <= 0) return undefined;

  // The dump has no display dimensions. Clip the known upper/left screen edges;
  // right/bottom clipping cannot be done reliably without a viewport size.
  const clippedLeft = Math.max(0, left);
  const clippedTop = Math.max(0, top);
  if (right <= clippedLeft || bottom <= clippedTop) return undefined;
  return [clippedLeft, clippedTop, right, bottom];
}

function parseNode(attrs: Record<string, string>, passwordBlocked: boolean): NodeData {
  const className = clip(attribute(attrs, "class"), MAX_METADATA_LENGTH);
  const editable = flag(attrs, "editable") ||
    /(?:EditText|AutoCompleteTextView|MultiAutoCompleteTextView)/.test(className);
  const password = passwordBlocked || flag(attrs, "password");
  return {
    bounds: parseBounds(attribute(attrs, "bounds")),
    text: password ? "" : label(attribute(attrs, "text")),
    description: password ? "" : label(attribute(attrs, "content-desc")),
    resourceId: clip(attribute(attrs, "resource-id"), MAX_METADATA_LENGTH),
    className,
    packageName: attribute(attrs, "package"),
    clickable: flag(attrs, "clickable"),
    editable,
    scrollable: flag(attrs, "scrollable"),
    enabled: flag(attrs, "enabled"),
    checkable: flag(attrs, "checkable"),
    checked: flag(attrs, "checked"),
    focused: flag(attrs, "focused"),
    focusable: flag(attrs, "focusable"),
    longClickable: flag(attrs, "long-clickable"),
    password,
    selected: flag(attrs, "selected"),
  };
}

function isUseful(node: NodeData): boolean {
  return node.clickable || node.editable || node.scrollable || node.longClickable ||
    node.focusable || node.checkable || node.text.length > 0 || node.description.length > 0;
}

function observedNode(node: NodeData): ObservedNode | undefined {
  if (!node.bounds || !isUseful(node)) return undefined;
  return {
    bounds: node.bounds,
    text: node.text,
    description: node.description,
    resourceId: node.resourceId,
    className: node.className,
    clickable: node.clickable,
    editable: node.editable,
    scrollable: node.scrollable,
    enabled: node.enabled,
    checkable: node.checkable,
    checked: node.checked,
    focused: node.focused,
    focusable: node.focusable,
    longClickable: node.longClickable,
    password: node.password,
    selected: node.selected,
  };
}

function validPackageName(value: string): boolean {
  return value.length <= MAX_METADATA_LENGTH &&
    /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(value);
}

function signatureFor(packageName: string, roots: RootSummary[], nodes: ObservedNode[]): string {
  const controls = nodes
    .filter((node) => node.clickable || node.editable || node.scrollable || node.longClickable ||
      node.focusable || node.checkable)
    .map((node) => [
      node.className,
      node.resourceId,
      node.bounds,
      node.clickable,
      node.editable,
      node.scrollable,
      node.longClickable ?? false,
      node.focusable ?? false,
      node.checkable ?? false,
      node.checked ?? false,
      node.password ?? false,
      node.selected ?? false,
      node.focused ?? false,
      node.enabled,
      // An editable value is user data, not structure. Labels on other controls
      // distinguish otherwise-identical buttons without hashing unrelated text.
      node.clickable && !node.editable ? node.text : "",
      node.clickable && !node.editable ? node.description : "",
    ]);
  const structure = JSON.stringify({
    packageName,
    roots: roots.map((root) => [root.className, root.resourceId, root.bounds ?? null]),
    controls,
  });
  return createHash("sha256").update("omp-phone-observation-v1\0").update(structure).digest("hex");
}

export function parseObservation(xml: string): {
  packageName: string;
  nodes: ObservedNode[];
  signature: string;
} {
  if (typeof xml !== "string" || xml.length === 0) {
    throw new Error("Invalid accessibility XML: empty document");
  }

  const frames: Frame[] = [];
  const nodes: ObservedNode[] = [];
  let sawDocumentRoot = false;
  let invalidHierarchy = false;
  let doctypeSeen = false;
  let rootNodeCount = 0;
  let root: NodeData | undefined;
  const roots: RootSummary[] = [];
  let parseError: unknown;

  const parser = new SaxesParser();
  parser.on("error", (error: Error) => {
    parseError ??= error;
  });
  parser.on("doctype", () => {
    doctypeSeen = true;
  });
  parser.on("opentag", (tag) => {
    const parent = frames[frames.length - 1];
    if (!parent) {
      if (sawDocumentRoot || tag.name !== "hierarchy") {
        invalidHierarchy = true;
        frames.push({ kind: "invalid" });
        return;
      }
      sawDocumentRoot = true;
      frames.push({ kind: "hierarchy" });
      return;
    }

    if (parent.kind === "hierarchy") {
      if (tag.name !== "node") {
        invalidHierarchy = true;
        frames.push({ kind: "invalid" });
        return;
      }
      rootNodeCount++;
      const node = parseNode(tag.attributes, false);
      if (rootNodeCount === 1) root = node;
      if (roots.length < MAX_NODES) {
        roots.push({ className: node.className, resourceId: node.resourceId, bounds: node.bounds });
      }
      const observed = observedNode(node);
      if (observed && nodes.length < MAX_NODES) nodes.push(observed);
      frames.push({ kind: "node", passwordBlocked: node.password });
      return;
    }

    if (parent.kind !== "node" || tag.name !== "node") {
      invalidHierarchy = true;
      frames.push({ kind: "invalid" });
      return;
    }

    const node = parseNode(tag.attributes, parent.passwordBlocked);
    const observed = observedNode(node);
    if (observed && nodes.length < MAX_NODES) nodes.push(observed);
    frames.push({ kind: "node", passwordBlocked: parent.passwordBlocked || node.password });
  });
  parser.on("closetag", () => {
    frames.pop();
  });

  try {
    parser.write(xml).close();
  } catch (error) {
    parseError ??= error;
  }

  if (doctypeSeen) throw new Error("Invalid accessibility XML: DOCTYPE is not allowed");
  if (parseError) throw new Error("Invalid accessibility XML: malformed document");
  if (invalidHierarchy || !sawDocumentRoot || rootNodeCount === 0 || !root ||
      !validPackageName(root.packageName)) {
    throw new Error("Invalid accessibility XML: missing or invalid hierarchy root");
  }

  const packageName = root.packageName;
  return { packageName, nodes, signature: signatureFor(packageName, roots, nodes) };
}
