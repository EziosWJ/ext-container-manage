// Shared desktop UI primitives for the GoDesk ext-container-manage plugin.
//
// Safety contract: every user- or service-provided string reaches the DOM via
// textContent / document.createTextNode. This module never assembles markup
// from strings, and `el()` deliberately ignores an `html` attribute.
//
// Styling contract: all nodes carry `cm-*` class names and never hard-code
// theme colors; any inline color is expressed through `--godesk-*` variables.

import * as formatModule from "./format.js";

/* -------------------------------------------------------------------------- */
/* format.js imports with guarded fallbacks                                    */
/* -------------------------------------------------------------------------- */

// `format.js` is specified in contract §3. It is imported as a namespace (not
// as named bindings) so a partially authored module degrades to the local
// fallbacks below instead of failing the whole module graph at load time.
const formatNamespace = formatModule && typeof formatModule === "object" ? formatModule : {};

function pickFormat(name, fallback) {
  const candidate = formatNamespace[name];
  return typeof candidate === "function" ? candidate : fallback;
}

function fallbackByteLength(input) {
  const text = input === null || input === undefined ? "" : String(input);
  if (typeof TextEncoder !== "undefined") {
    try {
      return new TextEncoder().encode(text).length;
    } catch {
      /* fall through to manual counting */
    }
  }
  let bytes = 0;
  for (const char of Array.from(text)) {
    const code = char.codePointAt(0);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code < 0x10000) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

function fallbackFmtBytes(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB", "PB", "EB"];
  let index = -1;
  let size = bytes;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  const digits = size >= 100 ? 0 : 1;
  return `${size.toFixed(digits)} ${units[index]}`;
}

function fallbackFmtPercent(value, digits = 1) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "—";
  return `${number.toFixed(digits)}%`;
}

function splitLines(text) {
  return String(text === null || text === undefined ? "" : text)
    .replace(/\r\n/g, "\n")
    .split("\n");
}

function fallbackDiffLines(oldText, newText) {
  const left = splitLines(oldText);
  const right = splitLines(newText);
  const n = left.length;
  const m = right.length;
  if (n * m > 1000000) {
    const removed = left.map((text, index) => ({ type: "del", oldLine: index + 1, newLine: null, text }));
    const added = right.map((text, index) => ({ type: "add", oldLine: null, newLine: index + 1, text }));
    return removed.concat(added);
  }
  const width = m + 1;
  const table = new Uint32Array((n + 1) * width);
  for (let i = 1; i <= n; i += 1) {
    for (let j = 1; j <= m; j += 1) {
      table[i * width + j] =
        left[i - 1] === right[j - 1]
          ? table[(i - 1) * width + j - 1] + 1
          : Math.max(table[(i - 1) * width + j], table[i * width + j - 1]);
    }
  }
  const ops = [];
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    if (left[i - 1] === right[j - 1]) {
      ops.push({ type: "same", text: left[i - 1] });
      i -= 1;
      j -= 1;
    } else if (table[(i - 1) * width + j] >= table[i * width + j - 1]) {
      ops.push({ type: "del", text: left[i - 1] });
      i -= 1;
    } else {
      ops.push({ type: "add", text: right[j - 1] });
      j -= 1;
    }
  }
  while (i > 0) {
    ops.push({ type: "del", text: left[i - 1] });
    i -= 1;
  }
  while (j > 0) {
    ops.push({ type: "add", text: right[j - 1] });
    j -= 1;
  }
  ops.reverse();
  // A replaced line should read "− old" then "+ new". The LCS trace emits
  // additions before removals inside a changed block, so reorder each block.
  const ordered = [];
  for (let index = 0; index < ops.length; index += 1) {
    if (ops[index].type === "same") {
      ordered.push(ops[index]);
      continue;
    }
    const block = [];
    while (index < ops.length && ops[index].type !== "same") {
      block.push(ops[index]);
      index += 1;
    }
    index -= 1;
    for (const op of block) if (op.type === "del") ordered.push(op);
    for (const op of block) if (op.type === "add") ordered.push(op);
  }
  let oldLine = 0;
  let newLine = 0;
  return ordered.map((op) => {
    if (op.type === "same") {
      oldLine += 1;
      newLine += 1;
      return { type: "same", oldLine, newLine, text: op.text };
    }
    if (op.type === "add") {
      newLine += 1;
      return { type: "add", oldLine: null, newLine, text: op.text };
    }
    oldLine += 1;
    return { type: "del", oldLine, newLine: null, text: op.text };
  });
}

function fallbackDiffStats(lines) {
  let added = 0;
  let removed = 0;
  for (const line of Array.isArray(lines) ? lines : []) {
    if (line && line.type === "add") added += 1;
    else if (line && line.type === "del") removed += 1;
  }
  return { added, removed };
}

const byteLength = pickFormat("byteLength", fallbackByteLength);
const fmtBytes = pickFormat("fmtBytes", fallbackFmtBytes);
const fmtPercent = pickFormat("fmtPercent", fallbackFmtPercent);
const diffLines = pickFormat("diffLines", fallbackDiffLines);
const diffStats = pickFormat("diffStats", fallbackDiffStats);

/* -------------------------------------------------------------------------- */
/* Small helpers                                                              */
/* -------------------------------------------------------------------------- */

const SVG_NS = "http://www.w3.org/2000/svg";

let uidSequence = 0;

export function uid(prefix = "cm") {
  uidSequence += 1;
  return `${prefix}-${uidSequence}`;
}

/** Join class names, dropping empty/false entries. */
function cls(...parts) {
  const out = [];
  for (const part of parts) {
    if (!part) continue;
    if (Array.isArray(part)) {
      const nested = cls(...part);
      if (nested) out.push(nested);
      continue;
    }
    out.push(String(part));
  }
  return out.join(" ");
}

function isNode(value) {
  return Boolean(value) && typeof value === "object" && typeof value.nodeType === "number";
}

function textOf(value) {
  if (value === null || value === undefined) return "";
  return String(value);
}

/** Human readable rendering of an error `details` payload. */
function formatDetails(details) {
  if (details === null || details === undefined) return "";
  if (typeof details === "string") return details;
  if (typeof details === "object" && typeof details.output === "string" && details.output.trim() !== "") {
    return details.output;
  }
  try {
    return JSON.stringify(details, null, 2);
  } catch {
    return String(details);
  }
}

function fmtNumber(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "—";
  // Two decimals for sub-10 readings, one above that: `%` values should stay
  // readable in a tooltip without inventing precision.
  const digits = Math.abs(number) >= 10 ? 1 : 2;
  return number.toFixed(digits).replace(/\.?0+$/, "") || "0";
}

/* -------------------------------------------------------------------------- */
/* el(): zero-dependency, injection-proof element builder                     */
/* -------------------------------------------------------------------------- */

function appendChildren(node, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false || child === true || child === "") continue;
    if (Array.isArray(child)) {
      appendChildren(node, child);
      continue;
    }
    if (isNode(child)) {
      node.append(child);
      continue;
    }
    // Primitive values (including numbers and objects) become plain text.
    node.append(document.createTextNode(String(child)));
  }
}

// Attributes whose value must be a literal "true"/"false" string rather than
// an empty attribute (browser semantics for these is three-valued).
const STRINGIFIED_BOOLEANS = new Set(["spellcheck", "contenteditable", "draggable"]);

const BOOLEAN_PROPS = new Set([
  "checked",
  "defaultChecked",
  "disabled",
  "hidden",
  "indeterminate",
  "multiple",
  "noValidate",
  "open",
  "readOnly",
  "required",
  "selected",
  "autofocus",
]);

export function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  if (attrs && typeof attrs === "object") {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === undefined || value === null) continue;
      if (key === "class" || key === "className") {
        node.setAttribute("class", Array.isArray(value) ? cls(...value) : String(value));
        continue;
      }
      if (key === "dataset" && typeof value === "object") {
        for (const [dataKey, dataValue] of Object.entries(value)) {
          if (dataValue === undefined || dataValue === null) continue;
          node.dataset[dataKey] = String(dataValue);
        }
        continue;
      }
      if (key === "style" && value && typeof value === "object") {
        for (const [styleKey, styleValue] of Object.entries(value)) {
          if (styleValue === undefined || styleValue === null) continue;
          if (styleKey.startsWith("--")) node.style.setProperty(styleKey, String(styleValue));
          else node.style[styleKey] = String(styleValue);
        }
        continue;
      }
      if (key === "style" && typeof value === "string") {
        node.setAttribute("style", value);
        continue;
      }
      if (key === "text") {
        node.textContent = String(value);
        continue;
      }
      if (key === "html") {
        // Deliberately ignored: strings must never be parsed as markup.
        continue;
      }
      if (key.startsWith("on") && key.length > 2 && typeof value === "function") {
        node.addEventListener(key.slice(2).toLowerCase(), value);
        continue;
      }
      if (BOOLEAN_PROPS.has(key)) {
        node[key] = Boolean(value);
        continue;
      }
      if (key === "value") {
        node.value = value;
        continue;
      }
      if (key.startsWith("aria-") || key === "role") {
        node.setAttribute(key, value === true ? "true" : value === false ? "false" : String(value));
        continue;
      }
      if (typeof value === "boolean" && STRINGIFIED_BOOLEANS.has(key)) {
        node.setAttribute(key, value ? "true" : "false");
        continue;
      }
      if (value === false) continue;
      if (value === true) {
        node.setAttribute(key, "");
        continue;
      }
      node.setAttribute(key, String(value));
    }
  }
  appendChildren(node, children);
  return node;
}

/* -------------------------------------------------------------------------- */
/* Lucide-style stroke icon set                                               */
/* -------------------------------------------------------------------------- */

const CUBE_OUTLINE = "M3 8l9-5 9 5v8l-9 5-9-5V8z";
const CUBE_TOP = "M3 8l9 5 9-5";
const CUBE_MID = "M12 13V21";
const SHIELD_OUTLINE = "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z";
const GEAR_PATH =
  "M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z";

const ICONS = {
  dashboard: [
    ["rect", { x: "3", y: "3", width: "7", height: "9", rx: "1" }],
    ["rect", { x: "14", y: "3", width: "7", height: "5", rx: "1" }],
    ["rect", { x: "14", y: "12", width: "7", height: "9", rx: "1" }],
    ["rect", { x: "3", y: "16", width: "7", height: "5", rx: "1" }],
  ],
  box: [
    ["path", { d: CUBE_OUTLINE }],
    ["path", { d: CUBE_TOP }],
    ["path", { d: CUBE_MID }],
  ],
  layers: [
    ["polygon", { points: "12 2 2 7 12 12 22 7 12 2" }],
    ["polyline", { points: "2 12 12 17 22 12" }],
    ["polyline", { points: "2 17 12 22 22 17" }],
  ],
  "hard-drive": [
    ["line", { x1: "22", y1: "12", x2: "2", y2: "12" }],
    [
      "path",
      {
        d: "M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z",
      },
    ],
    ["line", { x1: "6", y1: "16", x2: "6.01", y2: "16" }],
    ["line", { x1: "10", y1: "16", x2: "10.01", y2: "16" }],
  ],
  network: [
    ["rect", { x: "9", y: "2", width: "6", height: "5", rx: "1" }],
    ["rect", { x: "2", y: "16", width: "6", height: "5", rx: "1" }],
    ["rect", { x: "16", y: "16", width: "6", height: "5", rx: "1" }],
    ["path", { d: "M12 7v4" }],
    ["path", { d: "M12 11H5v5" }],
    ["path", { d: "M12 11h7v5" }],
  ],
  settings: [
    ["path", { d: GEAR_PATH }],
    ["circle", { cx: "12", cy: "12", r: "3" }],
  ],
  play: [["polygon", { points: "6 3 20 12 6 21 6 3" }]],
  square: [["rect", { x: "3", y: "3", width: "18", height: "18", rx: "2" }]],
  "rotate-cw": [
    ["path", { d: "M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" }],
    ["path", { d: "M21 3v5h-5" }],
  ],
  pause: [
    ["rect", { x: "6", y: "4", width: "4", height: "16" }],
    ["rect", { x: "14", y: "4", width: "4", height: "16" }],
  ],
  trash: [
    ["polyline", { points: "3 6 5 6 21 6" }],
    ["path", { d: "M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" }],
    ["path", { d: "M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" }],
    ["line", { x1: "10", y1: "11", x2: "10", y2: "17" }],
    ["line", { x1: "14", y1: "11", x2: "14", y2: "17" }],
  ],
  plus: [
    ["line", { x1: "12", y1: "5", x2: "12", y2: "19" }],
    ["line", { x1: "5", y1: "12", x2: "19", y2: "12" }],
  ],
  minus: [["line", { x1: "5", y1: "12", x2: "19", y2: "12" }]],
  upload: [
    ["path", { d: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" }],
    ["polyline", { points: "17 8 12 3 7 8" }],
    ["line", { x1: "12", y1: "3", x2: "12", y2: "15" }],
  ],
  download: [
    ["path", { d: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" }],
    ["polyline", { points: "7 10 12 15 17 10" }],
    ["line", { x1: "12", y1: "15", x2: "12", y2: "3" }],
  ],
  search: [
    ["circle", { cx: "11", cy: "11", r: "8" }],
    ["line", { x1: "21", y1: "21", x2: "16.65", y2: "16.65" }],
  ],
  x: [
    ["line", { x1: "18", y1: "6", x2: "6", y2: "18" }],
    ["line", { x1: "6", y1: "6", x2: "18", y2: "18" }],
  ],
  check: [["polyline", { points: "20 6 9 17 4 12" }]],
  "check-circle": [
    ["path", { d: "M22 11.08V12a10 10 0 1 1-5.93-9.14" }],
    ["polyline", { points: "22 4 12 14.01 9 11.01" }],
  ],
  "x-circle": [
    ["circle", { cx: "12", cy: "12", r: "10" }],
    ["line", { x1: "15", y1: "9", x2: "9", y2: "15" }],
    ["line", { x1: "9", y1: "9", x2: "15", y2: "15" }],
  ],
  "alert-triangle": [
    [
      "path",
      {
        d: "M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z",
      },
    ],
    ["line", { x1: "12", y1: "9", x2: "12", y2: "13" }],
    ["line", { x1: "12", y1: "17", x2: "12.01", y2: "17" }],
  ],
  "alert-circle": [
    ["circle", { cx: "12", cy: "12", r: "10" }],
    ["line", { x1: "12", y1: "8", x2: "12", y2: "12" }],
    ["line", { x1: "12", y1: "16", x2: "12.01", y2: "16" }],
  ],
  info: [
    ["circle", { cx: "12", cy: "12", r: "10" }],
    ["line", { x1: "12", y1: "16", x2: "12", y2: "12" }],
    ["line", { x1: "12", y1: "8", x2: "12.01", y2: "8" }],
  ],
  "help-circle": [
    ["circle", { cx: "12", cy: "12", r: "10" }],
    ["path", { d: "M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" }],
    ["line", { x1: "12", y1: "17", x2: "12.01", y2: "17" }],
  ],
  "refresh-cw": [
    ["path", { d: "M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" }],
    ["path", { d: "M21 3v5h-5" }],
    ["path", { d: "M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" }],
    ["path", { d: "M8 16H3v5" }],
  ],
  "more-horizontal": [
    ["circle", { cx: "5", cy: "12", r: "1" }],
    ["circle", { cx: "12", cy: "12", r: "1" }],
    ["circle", { cx: "19", cy: "12", r: "1" }],
  ],
  menu: [
    ["line", { x1: "3", y1: "6", x2: "21", y2: "6" }],
    ["line", { x1: "3", y1: "12", x2: "21", y2: "12" }],
    ["line", { x1: "3", y1: "18", x2: "21", y2: "18" }],
  ],
  terminal: [
    ["polyline", { points: "4 17 10 11 4 5" }],
    ["line", { x1: "12", y1: "19", x2: "20", y2: "19" }],
  ],
  "file-text": [
    ["path", { d: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" }],
    ["polyline", { points: "14 2 14 8 20 8" }],
    ["line", { x1: "16", y1: "13", x2: "8", y2: "13" }],
    ["line", { x1: "16", y1: "17", x2: "8", y2: "17" }],
    ["line", { x1: "10", y1: "9", x2: "8", y2: "9" }],
  ],
  folder: [["path", { d: "M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" }]],
  copy: [
    ["rect", { x: "9", y: "9", width: "13", height: "13", rx: "2" }],
    ["path", { d: "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" }],
  ],
  eye: [
    ["path", { d: "M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" }],
    ["circle", { cx: "12", cy: "12", r: "3" }],
  ],
  "eye-off": [
    ["path", { d: "M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" }],
    ["circle", { cx: "12", cy: "12", r: "3" }],
    ["line", { x1: "3", y1: "3", x2: "21", y2: "21" }],
  ],
  "chevron-down": [["polyline", { points: "6 9 12 15 18 9" }]],
  "chevron-up": [["polyline", { points: "18 15 12 9 6 15" }]],
  "chevron-left": [["polyline", { points: "15 18 9 12 15 6" }]],
  "chevron-right": [["polyline", { points: "9 18 15 12 9 6" }]],
  "arrow-left": [
    ["line", { x1: "19", y1: "12", x2: "5", y2: "12" }],
    ["polyline", { points: "12 19 5 12 12 5" }],
  ],
  "arrow-right": [
    ["line", { x1: "5", y1: "12", x2: "19", y2: "12" }],
    ["polyline", { points: "12 5 19 12 12 19" }],
  ],
  "arrow-up": [
    ["line", { x1: "12", y1: "19", x2: "12", y2: "5" }],
    ["polyline", { points: "5 12 12 5 19 12" }],
  ],
  "arrow-down": [
    ["line", { x1: "12", y1: "5", x2: "12", y2: "19" }],
    ["polyline", { points: "19 12 12 19 5 12" }],
  ],
  cpu: [
    ["rect", { x: "4", y: "4", width: "16", height: "16", rx: "2" }],
    ["rect", { x: "9", y: "9", width: "6", height: "6", rx: "1" }],
    ["line", { x1: "12", y1: "1.5", x2: "12", y2: "4" }],
    ["line", { x1: "12", y1: "20", x2: "12", y2: "22.5" }],
    ["line", { x1: "1.5", y1: "12", x2: "4", y2: "12" }],
    ["line", { x1: "20", y1: "12", x2: "22.5", y2: "12" }],
  ],
  activity: [["path", { d: "M22 12h-4l-3 9L9 3l-3 9H2" }]],
  shield: [["path", { d: SHIELD_OUTLINE }]],
  "shield-alert": [
    ["path", { d: SHIELD_OUTLINE }],
    ["line", { x1: "12", y1: "8", x2: "12", y2: "12" }],
    ["line", { x1: "12", y1: "16", x2: "12.01", y2: "16" }],
  ],
  lock: [
    ["rect", { x: "3", y: "11", width: "18", height: "11", rx: "2" }],
    ["path", { d: "M7 11V7a5 5 0 0 1 10 0v4" }],
  ],
  sparkles: [
    [
      "path",
      {
        d: "M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z",
      },
    ],
    ["path", { d: "M20 3v4" }],
    ["path", { d: "M22 5h-4" }],
  ],
  "git-compare": [
    ["circle", { cx: "6", cy: "6", r: "3" }],
    ["circle", { cx: "18", cy: "18", r: "3" }],
    ["path", { d: "M6 9v3a3 3 0 0 0 3 3h6" }],
    ["path", { d: "M18 15V9a3 3 0 0 0-3-3H9" }],
  ],
  save: [
    ["path", { d: "M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z" }],
    ["polyline", { points: "17 21 17 13 7 13 7 21" }],
    ["polyline", { points: "7 3 7 8 15 8" }],
  ],
  tag: [
    [
      "path",
      { d: "M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V4a2 2 0 0 1 2-2h8l8.59 8.59a2 2 0 0 1 0 2.82z" },
    ],
    ["line", { x1: "7", y1: "7", x2: "7.01", y2: "7" }],
  ],
  eraser: [
    [
      "path",
      {
        d: "m7 21-4.3-4.3c-1-1-1-2.5-1-3.4s0-2.4 1-3.4L15.8 3c1-1 2.5-1 3.4 0l3.6 3.6c1 1 1 2.5 0 3.4L13 21",
      },
    ],
    ["path", { d: "M22 21H7" }],
    ["path", { d: "m5 11 9 9" }],
  ],
  blocks: [
    ["rect", { x: "3", y: "3", width: "7", height: "7", rx: "1" }],
    ["rect", { x: "14", y: "3", width: "7", height: "7", rx: "1" }],
    ["rect", { x: "3", y: "14", width: "7", height: "7", rx: "1" }],
    ["rect", { x: "14", y: "14", width: "7", height: "7", rx: "1" }],
  ],
  package: [
    ["path", { d: CUBE_OUTLINE }],
    ["path", { d: CUBE_TOP }],
    ["path", { d: CUBE_MID }],
    ["path", { d: "M7.5 5.4L12 8l4.5-2.6" }],
  ],
  server: [
    ["rect", { x: "2", y: "2", width: "20", height: "8", rx: "2" }],
    ["rect", { x: "2", y: "14", width: "20", height: "8", rx: "2" }],
    ["line", { x1: "6", y1: "6", x2: "6.01", y2: "6" }],
    ["line", { x1: "6", y1: "18", x2: "6.01", y2: "18" }],
  ],
  link: [
    ["path", { d: "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" }],
    ["path", { d: "M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" }],
  ],
  unlink: [
    ["path", { d: "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" }],
    ["path", { d: "M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" }],
    ["line", { x1: "3.5", y1: "3.5", x2: "20.5", y2: "20.5" }],
  ],
  "panel-right": [
    ["rect", { x: "3", y: "3", width: "18", height: "18", rx: "2" }],
    ["line", { x1: "15", y1: "3", x2: "15", y2: "21" }],
  ],
  "maximize-2": [
    ["polyline", { points: "15 3 21 3 21 9" }],
    ["polyline", { points: "9 21 3 21 3 15" }],
    ["line", { x1: "21", y1: "3", x2: "14.5", y2: "9.5" }],
    ["line", { x1: "3", y1: "21", x2: "9.5", y2: "14.5" }],
  ],
  "minimize-2": [
    ["polyline", { points: "4 14 10 14 10 20" }],
    ["polyline", { points: "20 10 14 10 14 4" }],
    ["line", { x1: "10", y1: "14", x2: "3", y2: "21" }],
    ["line", { x1: "14", y1: "10", x2: "21", y2: "3" }],
  ],
  loader: [["path", { d: "M21 12a9 9 0 1 1-6.219-8.56" }]],
  sliders: [
    ["line", { x1: "3", y1: "6", x2: "9", y2: "6" }],
    ["line", { x1: "13", y1: "6", x2: "21", y2: "6" }],
    ["line", { x1: "3", y1: "12", x2: "6", y2: "12" }],
    ["line", { x1: "10", y1: "12", x2: "21", y2: "12" }],
    ["line", { x1: "3", y1: "18", x2: "13", y2: "18" }],
    ["line", { x1: "17", y1: "18", x2: "21", y2: "18" }],
    ["rect", { x: "9", y: "4", width: "4", height: "4", rx: "1" }],
    ["rect", { x: "6", y: "10", width: "4", height: "4", rx: "1" }],
    ["rect", { x: "13", y: "16", width: "4", height: "4", rx: "1" }],
  ],
  zap: [["polygon", { points: "13 2 3 14 12 14 11 22 21 10 12 10 13 2" }]],
  clock: [
    ["circle", { cx: "12", cy: "12", r: "10" }],
    ["polyline", { points: "12 6 12 12 16 14" }],
  ],
  inbox: [
    ["polyline", { points: "22 12 16 12 14 15 10 15 8 12 2 12" }],
    [
      "path",
      {
        d: "M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z",
      },
    ],
  ],
  database: [
    ["ellipse", { cx: "12", cy: "5", rx: "9", ry: "3" }],
    ["path", { d: "M21 12c0 1.66-4 3-9 3s-9-1.34-9-3" }],
    ["path", { d: "M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5" }],
  ],
  globe: [
    ["circle", { cx: "12", cy: "12", r: "10" }],
    ["line", { x1: "2", y1: "12", x2: "22", y2: "12" }],
    ["path", { d: "M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" }],
  ],
  "external-link": [
    ["path", { d: "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" }],
    ["polyline", { points: "15 3 21 3 21 9" }],
    ["line", { x1: "10", y1: "14", x2: "21", y2: "3" }],
  ],
  filter: [["polygon", { points: "22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" }]],
  plug: [
    ["line", { x1: "9", y1: "2", x2: "9", y2: "7" }],
    ["line", { x1: "15", y1: "2", x2: "15", y2: "7" }],
    ["path", { d: "M6 7h12v3a6 6 0 0 1-12 0V7z" }],
    ["path", { d: "M12 16v6" }],
  ],
  wrench: [
    [
      "path",
      {
        d: "M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z",
      },
    ],
  ],
  power: [
    ["path", { d: "M18.36 6.64a9 9 0 1 1-12.73 0" }],
    ["line", { x1: "12", y1: "2", x2: "12", y2: "12" }],
  ],
  edit: [
    ["path", { d: "M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" }],
    ["path", { d: "M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" }],
  ],
  key: [
    ["circle", { cx: "7.5", cy: "15.5", r: "5.5" }],
    ["path", { d: "M21 2l-9.6 9.6" }],
    ["path", { d: "M15.5 7.5l3 3L22 7l-3-3" }],
  ],
  list: [
    ["line", { x1: "8", y1: "6", x2: "21", y2: "6" }],
    ["line", { x1: "8", y1: "12", x2: "21", y2: "12" }],
    ["line", { x1: "8", y1: "18", x2: "21", y2: "18" }],
    ["line", { x1: "3", y1: "6", x2: "3.01", y2: "6" }],
    ["line", { x1: "3", y1: "12", x2: "3.01", y2: "12" }],
    ["line", { x1: "3", y1: "18", x2: "3.01", y2: "18" }],
  ],
  calendar: [
    ["rect", { x: "3", y: "4", width: "18", height: "18", rx: "2" }],
    ["line", { x1: "16", y1: "2", x2: "16", y2: "6" }],
    ["line", { x1: "8", y1: "2", x2: "8", y2: "6" }],
    ["line", { x1: "3", y1: "10", x2: "21", y2: "10" }],
  ],
  hash: [
    ["line", { x1: "4", y1: "9", x2: "20", y2: "9" }],
    ["line", { x1: "4", y1: "15", x2: "20", y2: "15" }],
    ["line", { x1: "10", y1: "3", x2: "8", y2: "21" }],
    ["line", { x1: "16", y1: "3", x2: "14", y2: "21" }],
  ],
  circle: [["circle", { cx: "12", cy: "12", r: "10" }]],
};

export function icon(name, size = 16, opts = {}) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", String(opts.strokeWidth || 2));
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("class", cls("cm-icon", opts.className));
  // Unknown names degrade to a neutral ring instead of throwing.
  const spec = (Object.prototype.hasOwnProperty.call(ICONS, name) ? ICONS[name] : null) || ICONS.circle;
  for (const [tag, attributes] of spec) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
    svg.append(node);
  }
  return svg;
}

export function spinner(size = 16, label) {
  const node = el("span", {
    class: "cm-spinner",
    role: label ? "status" : null,
    "aria-label": label ? textOf(label) : null,
    "aria-hidden": label ? null : "true",
  });
  const pixels = Math.max(8, Number(size) || 16);
  node.style.width = `${pixels}px`;
  node.style.height = `${pixels}px`;
  node.style.display = "inline-block";
  node.style.boxSizing = "border-box";
  // Ring fallback: style.css draws the ring; these inline values keep it visible
  // if the stylesheet has not loaded yet.
  node.style.border = "2px solid var(--godesk-divider)";
  node.style.borderTopColor = "var(--godesk-accent)";
  node.style.borderRadius = "50%";
  node.style.animation = "cm-spin 0.8s linear infinite";
  return node;
}

export function button(label, opts = {}) {
  const {
    variant = "secondary",
    icon: iconName,
    iconSize,
    onClick,
    disabled = false,
    type = "button",
    title,
    ariaLabel,
    compact = false,
    block = false,
    loading = false,
    pressed = false,
    className,
    id,
    name,
  } = opts;
  const hasLabel = label !== null && label !== undefined && String(label) !== "";
  const classes = cls(
    "cm-btn",
    `cm-btn-${variant}`,
    compact && "cm-btn-compact",
    block && "cm-btn-block",
    !hasLabel && iconName && "cm-btn-icon",
    pressed && "is-pressed",
    className,
  );
  const btn = el("button", {
    class: classes,
    type,
    id,
    name,
    disabled: Boolean(disabled) || Boolean(loading),
    title: title || undefined,
    "aria-label": ariaLabel || (hasLabel ? undefined : title || "操作"),
    "aria-pressed": pressed ? "true" : undefined,
    "aria-busy": loading ? "true" : undefined,
  });
  if (loading) btn.append(spinner(compact ? 13 : 15));
  else if (iconName) btn.append(icon(iconName, iconSize || (compact ? 15 : 16)));
  if (hasLabel) btn.append(el("span", { class: "cm-btn-label" }, label));
  if (block) btn.style.width = "100%";
  if (typeof onClick === "function") btn.addEventListener("click", onClick);
  return btn;
}

export function linkButton(label, href, opts = {}) {
  const {
    variant = "secondary",
    icon: iconName,
    compact = false,
    className,
    title,
    external = false,
    ariaLabel,
    onClick,
  } = opts;
  const hasLabel = label !== null && label !== undefined && String(label) !== "";
  const link = el(
    "a",
    {
      class: cls("cm-btn", `cm-btn-${variant}`, compact && "cm-btn-compact", !hasLabel && iconName && "cm-btn-icon", className),
      href,
      title,
      "aria-label": ariaLabel || (hasLabel ? undefined : title || "链接"),
      target: external ? "_blank" : undefined,
      rel: external ? "noopener noreferrer" : undefined,
    },
    iconName ? icon(iconName, compact ? 15 : 16) : null,
    hasLabel ? el("span", { class: "cm-btn-label" }, label) : null,
  );
  if (typeof onClick === "function") link.addEventListener("click", onClick);
  return link;
}

/** Toggle a button between idle and busy without losing its label or state. */
export function buttonBusy(btn, busy, busyLabel = "处理中…") {
  if (!btn) return btn;
  if (busy) {
    if (!btn._cmIdleState) {
      btn._cmIdleState = {
        nodes: Array.from(btn.childNodes).map((node) => node.cloneNode(true)),
        disabled: btn.disabled,
        ariaLabel: btn.getAttribute("aria-label"),
      };
    }
    btn.disabled = true;
    btn.setAttribute("aria-busy", "true");
    const busyNodes = [spinner(13)];
    if (busyLabel !== null && busyLabel !== undefined && String(busyLabel) !== "") {
      busyNodes.push(el("span", { class: "cm-btn-label" }, busyLabel));
    }
    btn.replaceChildren(...busyNodes);
    return btn;
  }
  btn.removeAttribute("aria-busy");
  if (btn._cmIdleState) {
    btn.replaceChildren(...btn._cmIdleState.nodes.map((node) => node.cloneNode(true)));
    btn.disabled = btn._cmIdleState.disabled;
    if (btn._cmIdleState.ariaLabel) btn.setAttribute("aria-label", btn._cmIdleState.ariaLabel);
    else btn.removeAttribute("aria-label");
    delete btn._cmIdleState;
  }
  return btn;
}

/* -------------------------------------------------------------------------- */
/* Badges and chips                                                           */
/* -------------------------------------------------------------------------- */

export function badge(text, tone = "neutral", opts = {}) {
  const root = el("span", {
    class: cls("cm-badge", `cm-badge-${tone}`, opts.mono && "cm-mono", opts.className),
    title: opts.title,
  });
  if (opts.dot) {
    root.append(
      el("span", { class: cls("cm-dot", opts.pulse && "cm-dot-pulse"), dataset: { tone }, "aria-hidden": "true" }),
    );
  }
  if (opts.icon) root.append(icon(opts.icon, 13));
  if (isNode(text)) root.append(text);
  else root.append(el("span", { class: "cm-badge-text" }, textOf(text)));
  return root;
}

export function chips(values = [], opts = {}) {
  const root = el("span", { class: cls("cm-chips", opts.className) });
  const list = Array.isArray(values) ? values : values ? [values] : [];
  const limit = Number.isFinite(Number(opts.limit)) ? Math.max(0, Number(opts.limit)) : list.length;
  list.slice(0, limit).forEach((value) => {
    const label = isNode(value) ? "" : textOf(value);
    if (opts.copyable && label && typeof navigator !== "undefined") {
      const btn = el(
        "button",
        {
          class: cls("cm-chip", "cm-chip-copy", opts.mono && "cm-mono"),
          type: "button",
          title: `复制 ${label}`,
          "aria-label": `复制 ${label}`,
        },
        el("span", { class: "cm-chip-text" }, label),
      );
      btn.addEventListener("click", async () => {
        const ok = await writeClipboard(label);
        if (ok) toast("已复制到剪贴板", "success");
        else toast("复制失败，请手动选择文本", "danger");
      });
      root.append(btn);
      return;
    }
    root.append(
      el(
        "span",
        { class: cls("cm-chip", opts.mono && "cm-mono"), title: label || undefined },
        isNode(value) ? value : el("span", { class: "cm-chip-text" }, label),
      ),
    );
  });
  if (list.length > limit) {
    root.append(
      el(
        "span",
        { class: "cm-chip cm-chip-more", title: list.slice(limit).map((entry) => textOf(entry)).join("、") },
        el("span", { class: "cm-chip-text" }, `+${list.length - limit}`),
      ),
    );
  }
  return root;
}

/* -------------------------------------------------------------------------- */
/* Clipboard                                                                  */
/* -------------------------------------------------------------------------- */

async function writeClipboard(rawText) {
  const value = textOf(rawText);
  if (typeof navigator !== "undefined" && navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      /* fall through to the legacy path */
    }
  }
  try {
    const proxy = el("textarea", { class: "cm-clipboard-proxy", readonly: true, "aria-hidden": "true", tabindex: "-1" });
    proxy.value = value;
    proxy.style.position = "fixed";
    proxy.style.top = "-9999px";
    proxy.style.opacity = "0";
    document.body.append(proxy);
    proxy.select();
    const ok = typeof document.execCommand === "function" ? document.execCommand("copy") : false;
    proxy.remove();
    return Boolean(ok);
  } catch {
    return false;
  }
}

export function copyButton(text, label = "") {
  const value = textOf(text);
  return button(label, {
    variant: "ghost",
    icon: "copy",
    compact: true,
    className: "cm-copy",
    title: label || "复制",
    ariaLabel: label || "复制",
    onClick: async () => {
      const ok = await writeClipboard(value);
      if (ok) toast("已复制到剪贴板", "success");
      else toast("复制失败，请手动选择文本", "danger");
    },
  });
}

/* -------------------------------------------------------------------------- */
/* actionMenu — portaled popover with full roving keyboard support            */
/* -------------------------------------------------------------------------- */

let activeMenu = null;

function menuItems(popover) {
  return Array.from(popover.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]')).filter(
    (node) => !node.disabled && node.getAttribute("aria-disabled") !== "true",
  );
}

function focusNode(node) {
  if (!node || typeof node.focus !== "function") return;
  try {
    node.focus({ preventScroll: true });
  } catch {
    try {
      node.focus();
    } catch {
      /* ignore */
    }
  }
}

function closeMenu(restoreFocus = false) {
  const ctx = activeMenu;
  if (!ctx) return;
  activeMenu = null;
  ctx.popover.hidden = true;
  if (ctx.popover.parentNode) ctx.popover.remove();
  ctx.root.classList.remove("is-open");
  ctx.trigger.setAttribute("aria-expanded", "false");
  if (restoreFocus && ctx.trigger.isConnected) focusNode(ctx.trigger);
}

function placeMenu(ctx) {
  const { trigger, popover, align } = ctx;
  const triggerRect = trigger.getBoundingClientRect();
  popover.style.visibility = "hidden";
  const popRect = popover.getBoundingClientRect();
  const viewportWidth = window.innerWidth || 0;
  const viewportHeight = window.innerHeight || 0;
  let left = triggerRect.left;
  if (align === "start") left = triggerRect.left;
  else if (align === "center") left = triggerRect.left + triggerRect.width / 2 - popRect.width / 2;
  else left = triggerRect.right - popRect.width;
  left = Math.max(8, Math.min(left, Math.max(8, viewportWidth - popRect.width - 8)));
  const spaceBelow = viewportHeight - triggerRect.bottom - 8;
  const openAbove = spaceBelow < popRect.height && triggerRect.top - 8 >= popRect.height;
  let top = openAbove ? triggerRect.top - popRect.height - 6 : triggerRect.bottom + 6;
  top = Math.max(8, Math.min(top, Math.max(8, viewportHeight - popRect.height - 8)));
  popover.style.left = `${Math.round(left)}px`;
  popover.style.top = `${Math.round(top)}px`;
  popover.style.visibility = "";
}

function openMenu(ctx, focusEdge = "first") {
  closeMenu(false);
  ctx.popover.hidden = false;
  document.body.append(ctx.popover);
  ctx.root.classList.add("is-open");
  ctx.trigger.setAttribute("aria-expanded", "true");
  activeMenu = ctx;
  placeMenu(ctx);
  const items = menuItems(ctx.popover);
  focusNode(focusEdge === "last" ? items[items.length - 1] : items[0]);
}

function handleGlobalPointerDown(event) {
  if (!activeMenu) return;
  const { root, popover } = activeMenu;
  if (root.contains(event.target) || popover.contains(event.target)) return;
  closeMenu(false);
}

function handleGlobalScroll(event) {
  if (!activeMenu) return;
  const target = event.target;
  if (isNode(target) && activeMenu.popover.contains(target)) return;
  closeMenu(false);
}

function handleGlobalResize() {
  if (activeMenu) closeMenu(false);
}

function handleGlobalHashChange() {
  if (activeMenu) closeMenu(false);
}

function handleGlobalKeydown(event) {
  if (event.key !== "Escape" || !activeMenu) return;
  event.preventDefault();
  event.stopPropagation();
  closeMenu(true);
}

if (typeof document !== "undefined") {
  document.addEventListener("pointerdown", handleGlobalPointerDown, true);
  document.addEventListener("keydown", handleGlobalKeydown, true);
}

if (typeof window !== "undefined") {
  window.addEventListener("scroll", handleGlobalScroll, { capture: true, passive: true });
  window.addEventListener("resize", handleGlobalResize, { passive: true });
  window.addEventListener("hashchange", handleGlobalHashChange);
}

export function actionMenu({ ariaLabel = "更多操作", items = [], align = "end" } = {}) {
  const menuId = uid("menu");
  const trigger = button("", {
    variant: "ghost",
    icon: "more-horizontal",
    compact: true,
    ariaLabel,
    title: ariaLabel,
  });
  trigger.setAttribute("aria-haspopup", "menu");
  trigger.setAttribute("aria-expanded", "false");
  trigger.setAttribute("aria-controls", menuId);

  const popover = el("div", {
    class: "cm-menu-popover",
    id: menuId,
    role: "menu",
    hidden: true,
    "aria-label": ariaLabel,
    "aria-orientation": "vertical",
  });
  // Positioning must work even before the stylesheet loads.
  popover.style.position = "fixed";
  popover.style.zIndex = "2000";

  for (const item of items) {
    if (!item) continue;
    if (item.divider) {
      popover.append(el("div", { class: "cm-menu-divider", role: "separator" }));
      continue;
    }
    if (item.heading) {
      popover.append(el("div", { class: "cm-menu-label", role: "presentation" }, textOf(item.heading)));
      continue;
    }
    const classes = cls("cm-menu-item", item.danger && "cm-menu-item-danger");
    if (item.href) {
      const link = el(
        "a",
        {
          class: classes,
          role: "menuitem",
          href: item.href,
          tabindex: "-1",
          target: item.external ? "_blank" : undefined,
          rel: item.external ? "noopener noreferrer" : undefined,
        },
        item.icon ? icon(item.icon, 15) : null,
        el("span", null, textOf(item.label)),
      );
      link.addEventListener("click", () => closeMenu(true));
      popover.append(link);
      continue;
    }
    const btn = el(
      "button",
      {
        class: classes,
        type: "button",
        role: "menuitem",
        tabindex: "-1",
        disabled: Boolean(item.disabled),
        "aria-disabled": item.disabled ? "true" : undefined,
        title: item.title,
      },
      item.icon ? icon(item.icon, 15) : null,
      el("span", null, textOf(item.label)),
      item.shortcut ? el("span", { class: "cm-menu-item-shortcut cm-mono" }, textOf(item.shortcut)) : null,
    );
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      // Return focus to the trigger: the menu node is gone from the DOM.
      closeMenu(true);
      if (typeof item.onSelect === "function") item.onSelect(item);
      else if (typeof item.onClick === "function") item.onClick(item);
    });
    popover.append(btn);
  }

  const ctx = { root: null, trigger, popover, align: align === "start" || align === "center" ? align : "end" };

  popover.addEventListener("keydown", (event) => {
    if (event.key === "Tab") {
      // Hand focus back to the trigger, then let the browser continue the tab
      // sequence from there instead of dropping focus on a removed element.
      closeMenu(true);
      return;
    }
    const list = menuItems(popover);
    if (list.length === 0) return;
    const index = list.indexOf(document.activeElement);
    let next = null;
    if (event.key === "ArrowDown") next = list[(index + 1) % list.length];
    else if (event.key === "ArrowUp") next = index <= 0 ? list[list.length - 1] : list[index - 1];
    else if (event.key === "Home") next = list[0];
    else if (event.key === "End") next = list[list.length - 1];
    if (!next) return;
    event.preventDefault();
    focusNode(next);
  });

  const root = el("div", { class: "cm-menu" }, trigger);
  ctx.root = root;

  trigger.addEventListener("click", (event) => {
    event.stopPropagation();
    const isSame = activeMenu && activeMenu.root === root;
    closeMenu(false);
    if (isSame) return;
    openMenu(ctx, "first");
  });

  trigger.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    if (activeMenu && activeMenu.root === root) {
      const list = menuItems(popover);
      focusNode(event.key === "ArrowDown" ? list[0] : list[list.length - 1]);
      return;
    }
    openMenu(ctx, event.key === "ArrowUp" ? "last" : "first");
  });

  root.closeMenu = () => closeMenu(false);
  return root;
}

/* -------------------------------------------------------------------------- */
/* Shared tone → icon mapping                                                 */
/* -------------------------------------------------------------------------- */

function toneIcon(tone) {
  switch (tone) {
    case "success":
      return "check-circle";
    case "warning":
      return "alert-triangle";
    case "danger":
      return "alert-circle";
    case "neutral":
      return "info";
    default:
      return "info";
  }
}

/* -------------------------------------------------------------------------- */
/* tabs                                                                       */
/* -------------------------------------------------------------------------- */

export function tabs({ items = [], value, onChange, label = "视图切换", compact = false } = {}) {
  const root = el("div", { class: cls("cm-tabs", compact && "cm-tabs-compact"), role: "tablist", "aria-label": label });
  const buttons = new Map();
  const list = Array.isArray(items) ? items : [];

  const apply = (id, focus, silent) => {
    if (!buttons.has(id)) return false;
    for (const [itemId, btn] of buttons) {
      const active = itemId === id;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
      btn.tabIndex = active ? 0 : -1;
      if (active && focus) focusNode(btn);
    }
    if (!silent && typeof onChange === "function") onChange(id);
    return true;
  };

  const select = (id, focus = false) => apply(id, focus, false);

  for (const item of list) {
    if (!item) continue;
    const btn = el(
      "button",
      {
        class: "cm-tab",
        type: "button",
        role: "tab",
        id: uid("tab"),
        "aria-selected": "false",
        tabindex: "-1",
        disabled: Boolean(item.disabled),
        title: item.title,
      },
      item.icon ? icon(item.icon, 16) : null,
      el("span", { class: "cm-tab-label" }, textOf(item.label)),
      item.count === undefined ? null : el("span", { class: "cm-tab-count" }, textOf(item.count)),
    );
    if (item.panel) {
      if (!item.panel.id) item.panel.id = uid("tabpanel");
      btn.setAttribute("aria-controls", item.panel.id);
      item.panel.setAttribute("role", "tabpanel");
      item.panel.setAttribute("aria-labelledby", btn.id);
    }
    btn.addEventListener("click", () => select(item.id));
    btn.addEventListener("keydown", (event) => {
      const enabled = list.filter((entry) => entry && !entry.disabled).map((entry) => entry.id);
      if (enabled.length === 0) return;
      const index = enabled.indexOf(item.id);
      let nextId = null;
      if (event.key === "ArrowRight" || event.key === "ArrowDown") nextId = enabled[(index + 1) % enabled.length];
      else if (event.key === "ArrowLeft" || event.key === "ArrowUp") nextId = enabled[(index - 1 + enabled.length) % enabled.length];
      else if (event.key === "Home") nextId = enabled[0];
      else if (event.key === "End") nextId = enabled[enabled.length - 1];
      if (nextId === null) return;
      event.preventDefault();
      select(nextId, true);
    });
    buttons.set(item.id, btn);
    root.append(btn);
  }

  // Seeding the active tab must not look like a user switch to the caller.
  const initial = value !== undefined && value !== null ? value : list[0] && list[0].id;
  if (initial !== undefined) apply(initial, false, true);

  // Returns the tablist itself (so it can be appended directly) while still
  // exposing `.root` and `.select` for views that prefer the object shape.
  root.root = root;
  root.select = select;
  return root;
}

/* -------------------------------------------------------------------------- */
/* feedback / toast / loading / empty                                         */
/* -------------------------------------------------------------------------- */

/**
 * Fix-up command rows: one copyable line each, so multi-step commands (e.g.
 * `usermod` then `newgrp`) stay individually actionable.
 */
function commandBlock(command, { rowClass = "cm-row", textClass = "cm-feedback-command" } = {}) {
  return textOf(command)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) =>
      el(
        "div",
        { class: rowClass },
        el("code", { class: cls(textClass, "cm-mono") }, line),
        copyButton(line, "复制"),
      ),
    );
}

export function feedback(message, tone = "info", opts = {}) {
  // Object shorthand: feedback({ message, tone, title, command, ... }).
  if (message && typeof message === "object" && !isNode(message) && !Array.isArray(message)) {
    opts = { ...message, ...opts };
    tone = message.tone || tone;
    message = message.message === undefined ? message.body : message.message;
  }
  const root = el("div", {
    class: cls("cm-feedback", opts.className),
    dataset: { tone },
    role: tone === "danger" || tone === "warning" ? "alert" : "status",
  });

  const headline = el("div", { class: "cm-feedback-title" }, icon(opts.icon || toneIcon(tone), 16));
  if (opts.title) {
    headline.append(el("span", null, textOf(opts.title)));
    root.append(headline);
    if (isNode(message)) root.append(message);
    else if (message !== undefined && message !== null && String(message) !== "") {
      root.append(el("div", { class: "cm-feedback-text" }, textOf(message)));
    }
  } else if (isNode(message)) {
    root.append(headline);
    root.append(message);
  } else {
    headline.append(el("span", null, message === undefined || message === null ? "" : textOf(message)));
    root.append(headline);
  }

  if (opts.command) {
    for (const row of commandBlock(opts.command)) root.append(row);
  }
  if (opts.details) {
    root.append(el("pre", { class: "cm-feedback-details" }, formatDetails(opts.details)));
  }
  if (opts.action) root.append(el("div", { class: "cm-feedback-action" }, opts.action));
  return root;
}

let toastHost = null;

export function toast(message, tone = "info", opts = {}) {
  if (typeof document === "undefined") return () => {};
  if (!toastHost || !toastHost.isConnected) {
    toastHost = el("div", { class: "cm-toasts", "aria-live": "polite", "aria-atomic": "false" });
    document.body.append(toastHost);
  }
  const item = el("div", { class: "cm-toast", dataset: { tone }, role: tone === "danger" ? "alert" : "status" });
  const content = isNode(message)
    ? message
    : el("span", { class: "cm-toast-message" }, message === null || message === undefined ? "" : String(message));
  let removed = false;
  let timer = null;
  const remove = () => {
    if (removed) return;
    removed = true;
    if (timer) clearTimeout(timer);
    item.classList.add("is-leaving");
    setTimeout(() => item.remove(), 140);
  };
  const close = button("", {
    variant: "ghost",
    icon: "x",
    ariaLabel: "关闭通知",
    compact: true,
    className: "cm-toast-close",
    // style.css pins this button to 24px; keep the hit target intact.
    onClick: remove,
  });
  item.append(el("span", { class: "cm-toast-icon", "aria-hidden": "true" }, icon(toneIcon(tone), 16)), content, close);
  toastHost.append(item);
  while (toastHost.childElementCount > 4) toastHost.firstElementChild.remove();
  timer = setTimeout(remove, Number.isFinite(Number(opts.duration)) ? Number(opts.duration) : tone === "danger" ? 8000 : 4500);
  return remove;
}

export function loadingBlock(message = "加载中…") {
  return el("div", { class: "cm-loading", role: "status", "aria-live": "polite" }, spinner(18), el("span", { class: "cm-loading-text" }, message));
}

export function emptyState({ title, body, action, secondaryAction, icon: iconName = "inbox" } = {}) {
  const root = el("div", { class: "cm-empty" });
  root.append(el("div", { class: "cm-empty-icon" }, icon(iconName, 24)));
  root.append(el("h3", { class: "cm-empty-title" }, title || "暂无内容"));
  if (isNode(body)) root.append(el("div", { class: "cm-empty-body" }, body));
  else if (body) root.append(el("p", { class: "cm-empty-body" }, textOf(body)));
  const actions = [];
  if (action) actions.push(action);
  if (secondaryAction) actions.push(secondaryAction);
  if (actions.length > 0) {
    root.append(el("div", { class: "cm-row", style: { justifyContent: "center", marginBlockStart: "8px" } }, actions));
  }
  return root;
}

/* -------------------------------------------------------------------------- */
/* stateView / errorToStateView — desktop ops recovery surfaces               */
/* -------------------------------------------------------------------------- */

const STATE_PRESETS = {
  not_installed: {
    icon: "package",
    tone: "warning",
    title: "未检测到容器引擎",
    message:
      "本机没有检测到 Docker 或 Podman。安装其中任意一个引擎后，即可管理容器、镜像、网络、存储卷与 Compose 项目。",
    command: "sudo apt-get update && sudo apt-get install -y docker.io\nsudo systemctl enable --now docker",
  },
  stopped: {
    icon: "power",
    tone: "warning",
    title: "容器引擎未运行",
    message: "引擎已安装，但守护进程或 Socket 服务处于停止状态。启动服务后重新检测即可恢复。",
    command: "sudo systemctl enable --now docker",
  },
  permission_denied: {
    icon: "lock",
    tone: "danger",
    title: "没有访问容器引擎的权限",
    message: "当前用户无权读写 /var/run/docker.sock（或 Podman 的对应 Socket）。把账号加入 engine 用户组并重新登录后再试。",
    command: "sudo usermod -aG docker $USER\nnewgrp docker",
  },
  error: {
    icon: "alert-triangle",
    tone: "danger",
    title: "容器引擎请求失败",
    message: "无法与容器引擎通信，可能是请求超时、Socket 损坏或返回了无法解析的响应。可以重试，或展开详细信息定位原因。",
    command: null,
  },
  empty: {
    icon: "inbox",
    tone: "neutral",
    title: "这里还没有数据",
    message: "引擎运行正常，但当前没有任何记录。可以直接创建，或导入已有的编排文件。",
    command: null,
  },
  filter_empty: {
    icon: "search",
    tone: "neutral",
    title: "没有匹配的结果",
    message: "当前筛选条件下没有匹配项。清空关键词或放宽筛选条件后再试。",
    command: null,
  },
};

function actionNode(action) {
  if (!action) return null;
  if (isNode(action)) return action;
  if (typeof action === "object" && action.label) {
    return button(action.label, {
      variant: action.variant || "secondary",
      icon: action.icon,
      disabled: action.disabled,
      onClick: action.onClick,
    });
  }
  return null;
}

export function stateView({ kind = "empty", title, message, command, details, primaryAction, secondaryAction } = {}) {
  const preset = STATE_PRESETS[kind] || STATE_PRESETS.error;
  const resolvedKind = STATE_PRESETS[kind] ? kind : "error";
  const titleId = uid("state-title");
  const root = el("div", { class: cls("cm-state", `cm-state-${resolvedKind}`), role: "group", "aria-labelledby": titleId });

  root.append(
    el(
      "span",
      { class: "cm-state-icon", dataset: { tone: preset.tone }, "aria-hidden": "true" },
      icon(preset.icon, 24),
    ),
  );
  root.append(el("h2", { class: "cm-state-title", id: titleId, tabindex: "-1" }, title || preset.title));

  if (isNode(message)) root.append(el("div", { class: "cm-state-message" }, message));
  else if (message !== undefined && message !== null && String(message) !== "") {
    root.append(el("p", { class: "cm-state-message" }, textOf(message)));
  } else {
    root.append(el("p", { class: "cm-state-message" }, preset.message));
  }

  const resolvedCommand = command === undefined ? preset.command : command;
  if (resolvedCommand) root.append(...commandBlock(resolvedCommand, { rowClass: "cm-state-cmd", textClass: "cm-mono" }));

  if (details) {
    root.append(
      el(
        "details",
        { class: "cm-state-details" },
        el("summary", null, "详细信息"),
        el("pre", { class: "cm-feedback-details" }, formatDetails(details)),
      ),
    );
  }

  const primary = actionNode(primaryAction);
  const secondary = actionNode(secondaryAction);
  if (primary || secondary) root.append(el("div", { class: "cm-state-actions" }, primary, secondary));

  return root;
}

const ERROR_STATE_MAP = {
  ENGINE_NOT_INSTALLED: "not_installed",
  ENGINE_STOPPED: "stopped",
  PERMISSION_DENIED: "permission_denied",
  NETWORK_ERROR: "error",
  IN_USE: "error",
  VALIDATION_ERROR: "error",
  NOT_FOUND: "error",
};

const ERROR_STATE_TITLES = {
  ENGINE_NOT_INSTALLED: "未检测到容器引擎",
  ENGINE_STOPPED: "容器引擎未运行",
  PERMISSION_DENIED: "没有访问容器引擎的权限",
  NETWORK_ERROR: "与引擎的连接中断",
  IN_USE: "资源正在使用中",
  VALIDATION_ERROR: "配置校验未通过",
  NOT_FOUND: "未找到目标资源",
};

const ERROR_STATE_MESSAGES = {
  IN_USE: "该资源仍被其他对象引用（例如容器还在运行、镜像正被某个容器使用）。解除引用后即可继续。",
  NOT_FOUND: "目标对象可能已被删除或重命名。刷新列表后重新打开即可。",
  VALIDATION_ERROR: "提交的配置没有通过校验。请根据详细信息修正后重试。",
};

export function errorToStateView(error, { onRetry, onOpenSettings } = {}) {
  const err = error && typeof error === "object" ? error : { message: textOf(error) };
  const code = err.code ? String(err.code) : "";
  const kind = ERROR_STATE_MAP[code] || "error";
  const title = ERROR_STATE_TITLES[code];
  const message = err.message ? textOf(err.message).trim() : ERROR_STATE_MESSAGES[code] || "";

  const primaryAction = typeof onRetry === "function"
    ? button("重新尝试", { variant: "primary", icon: "refresh-cw", onClick: onRetry })
    : null;
  const secondaryAction = typeof onOpenSettings === "function"
    ? button("打开设置", { variant: "secondary", icon: "settings", onClick: onOpenSettings })
    : null;

  return stateView({
    kind,
    title: title || undefined,
    message: message || undefined,
    command: err.command || undefined,
    details: err.details,
    primaryAction,
    secondaryAction,
  });
}

/* -------------------------------------------------------------------------- */
/* metaGrid                                                                   */
/* -------------------------------------------------------------------------- */

export function metaGrid(items = [], opts = {}) {
  const root = el("dl", { class: cls("cm-meta-grid", opts.compact && "cm-meta-grid-compact", opts.className) });
  if (opts.columns) root.style.gridTemplateColumns = `repeat(${Number(opts.columns)}, minmax(0, 1fr))`;
  for (const item of Array.isArray(items) ? items : []) {
    if (!item) continue;
    const entry = el("div", { class: "cm-meta-item" });
    entry.append(el("dt", { class: "cm-meta-label" }, item.label === undefined ? "" : textOf(item.label)));
    const valueWrap = el("dd", {
      class: cls("cm-meta-value", item.mono && "cm-mono"),
      style: item.tone ? { color: toneColor(item.tone) } : undefined,
      title: item.title === undefined ? undefined : textOf(item.title),
    });
    const hasValue = item.value !== null && item.value !== undefined && item.value !== "";
    if (isNode(item.value)) valueWrap.append(item.value);
    else valueWrap.append(textOf(hasValue ? item.value : "—"));
    if (item.copyText) valueWrap.append(copyButton(textOf(item.copyText), ""));
    entry.append(valueWrap);
    root.append(entry);
  }
  return root;
}

/* -------------------------------------------------------------------------- */
/* helpTip                                                                    */
/* -------------------------------------------------------------------------- */

let activeHelp = null;

function closeActiveHelp() {
  const closing = activeHelp;
  if (!closing) return;
  activeHelp = null;
  closing.hide();
}

if (typeof document !== "undefined") {
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape" || !activeHelp) return;
      if (!activeHelp.tip || !activeHelp.tip.isConnected) {
        activeHelp = null;
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      closeActiveHelp();
    },
    true,
  );
  // Capturing scroll also catches the scrollable panes the tip may float over.
  document.addEventListener("scroll", () => closeActiveHelp(), { capture: true, passive: true });
  if (typeof window !== "undefined") window.addEventListener("resize", () => closeActiveHelp());
}

/**
 * Question-mark affordance with a hover/focus tooltip.
 * The tip is `position: fixed` and re-parented into the nearest <dialog> (or
 * body) so it escapes `overflow: auto/hidden` panes and paints above a modal
 * dialog's ::backdrop.
 */
export function helpTip(message, label = "") {
  const tipId = uid("cm-help-tip");
  const tip = el("span", { class: "cm-help-tip", id: tipId, role: "tooltip", hidden: true }, textOf(message));
  const trigger = el(
    "button",
    {
      class: "cm-help-trigger",
      type: "button",
      "aria-label": label ? `${label}说明` : "说明",
      "aria-describedby": tipId,
    },
    icon("help-circle", 14),
  );
  const root = el("span", { class: "cm-help" }, trigger);

  function place() {
    const rect = trigger.getBoundingClientRect();
    const vw = document.documentElement.clientWidth || window.innerWidth || 0;
    const vh = document.documentElement.clientHeight || window.innerHeight || 0;
    // Measure from the top-left corner so a shrink-to-fit width never skews the maths.
    tip.style.left = "0px";
    tip.style.top = "0px";
    const tipRect = tip.getBoundingClientRect();
    let top = rect.bottom + 6;
    if (top + tipRect.height > vh - 8 && rect.top - tipRect.height - 6 >= 8) {
      top = rect.top - tipRect.height - 6;
    }
    // Never let the bubble hang off the bottom edge when neither side fits.
    if (top + tipRect.height > vh - 8) top = Math.max(8, vh - tipRect.height - 8);
    let left = rect.left + rect.width / 2 - tipRect.width / 2;
    left = Math.max(8, Math.min(left, vw - tipRect.width - 8));
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  }

  function show() {
    if (activeHelp && activeHelp.tip !== tip) closeActiveHelp();
    const host = trigger.closest("dialog") || document.body;
    if (!host) return;
    if (tip.parentNode !== host) host.append(tip);
    tip.hidden = false;
    activeHelp = { tip, hide };
    place();
  }

  function hide() {
    tip.hidden = true;
    tip.remove();
    if (activeHelp && activeHelp.tip === tip) activeHelp = null;
  }

  root.addEventListener("pointerenter", show);
  root.addEventListener("pointerleave", () => {
    if (document.activeElement !== trigger) hide();
  });
  trigger.addEventListener("focus", show);
  trigger.addEventListener("click", show);
  trigger.addEventListener("blur", () => {
    if (!root.matches(":hover")) hide();
  });

  // Callers can wire `aria-describedby` to the same id without hunting for the tip.
  root.tipId = tipId;
  root.tip = tip;
  root.show = show;
  root.hide = hide;
  return root;
}

/* -------------------------------------------------------------------------- */
/* section                                                                    */
/* -------------------------------------------------------------------------- */

export function section({ title, subtitle, help, actions, children, flush = false, compact = false, className } = {}) {
  const titleId = title ? uid("section-title") : undefined;
  const root = el("section", {
    class: cls("cm-section", compact && "is-compact", flush && "is-flush", className),
    "aria-labelledby": titleId,
  });
  if (title || subtitle || help || actions) {
    const titleNode = title
      ? el("h2", { class: "cm-section-title", id: titleId }, isNode(title) ? title : textOf(title))
      : null;
    const helpNode = help
      ? helpTip(help, typeof title === "string" ? title : isNode(title) ? title.textContent || "" : "")
      : null;
    root.append(
      el(
        "div",
        { class: "cm-section-head" },
        titleNode && helpNode
          ? el("div", { class: "cm-heading-with-help" }, titleNode, helpNode)
          : titleNode || helpNode,
        subtitle ? el("p", { class: "cm-section-subtitle" }, isNode(subtitle) ? subtitle : textOf(subtitle)) : null,
        actions ? el("div", { class: "cm-section-actions" }, actions) : null,
      ),
    );
  }
  // A flush panel hands its padding to the content (tables and consoles).
  const body = el("div", { class: "cm-section-body", style: flush ? { padding: "0" } : undefined }, children);
  root.append(body);
  return root;
}

/* -------------------------------------------------------------------------- */
/* filterToolbar                                                              */
/* -------------------------------------------------------------------------- */

function buildSearchBox(search) {
  if (isNode(search)) return search;
  const cfg = search && typeof search === "object" ? search : typeof search === "string" ? { placeholder: search } : {};
  const box = el("div", { class: "cm-search", role: "search" });
  box.append(icon("search", 15));
  const input = el("input", {
    class: "cm-search-input",
    type: "search",
    placeholder: cfg.placeholder || "搜索…",
    value: cfg.value === undefined ? "" : cfg.value,
    "aria-label": cfg.label || cfg.placeholder || "搜索",
    autocomplete: "off",
    spellcheck: "false",
    id: cfg.id,
    disabled: cfg.disabled,
  });
  if (typeof cfg.onInput === "function") input.addEventListener("input", () => cfg.onInput(input.value, input));
  if (typeof cfg.onSubmit === "function") {
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      cfg.onSubmit(input.value, input);
    });
  }
  box.append(input);

  const hasClear = typeof cfg.onClear === "function" || cfg.clearable === true;
  if (hasClear) {
    const clearBtn = el("button", {
      class: "cm-search-clear",
      type: "button",
      "aria-label": "清除搜索",
      title: "清除搜索",
    }, icon("x", 13));
    clearBtn.hidden = !input.value;
    const refresh = () => {
      clearBtn.hidden = !input.value;
    };
    input.addEventListener("input", refresh);
    clearBtn.addEventListener("click", () => {
      input.value = "";
      refresh();
      focusNode(input);
      if (typeof cfg.onClear === "function") cfg.onClear();
      if (typeof cfg.onInput === "function") cfg.onInput("", input);
    });
    box.append(clearBtn);
  }
  return box;
}

function buildChipGroup(chipsOption) {
  if (isNode(chipsOption)) return chipsOption;
  if (!Array.isArray(chipsOption)) return null;
  const group = el("div", { class: "cm-filter-chips", role: "group", "aria-label": "快速筛选" });
  for (const entry of chipsOption) {
    if (!entry) continue;
    if (isNode(entry)) {
      group.append(entry);
      continue;
    }
    const item = typeof entry === "string" ? { id: entry, label: entry } : entry;
    const active = Boolean(item.active);
    const labelText = textOf(item.label === undefined ? item.id : item.label);

    if (typeof item.onClick === "function") {
      const btn = el(
        "button",
        {
          class: "cm-filter-chip",
          type: "button",
          "aria-pressed": active ? "true" : "false",
          disabled: Boolean(item.disabled),
        },
        el("span", { class: "cm-chip-text" }, labelText),
        item.count === undefined ? null : el("span", { class: "cm-filter-count" }, textOf(item.count)),
      );
      btn.addEventListener("click", () => item.onClick(item, btn));
      group.append(btn);
      continue;
    }

    group.append(
      el(
        "span",
        {
          class: "cm-filter-chip",
          "aria-pressed": active ? "true" : "false",
          dataset: item.tone ? { tone: item.tone } : undefined,
        },
        el("span", { class: "cm-chip-text" }, labelText),
        item.count === undefined ? null : el("span", { class: "cm-filter-count" }, textOf(item.count)),
      ),
    );
  }
  return group;
}

export function filterToolbar({ search, chips: chipOption, filters, actions, className } = {}) {
  const root = el("div", { class: cls("cm-toolbar", className) });
  if (search) root.append(buildSearchBox(search));
  if (chipOption) {
    const group = buildChipGroup(chipOption);
    if (group) root.append(group);
  }
  if (filters) root.append(el("div", { class: "cm-toolbar-group" }, filters));
  if (actions) {
    root.append(el("span", { class: "cm-toolbar-spacer" }), el("div", { class: "cm-toolbar-group" }, actions));
  }
  return root;
}

const INTERACTIVE_SELECTOR =
  "button, a[href], input, select, textarea, label, [role=button], [contenteditable=true]";

function hideClass(level) {
  if (level === "sm") return "cm-col-hide-sm";
  if (level === "md") return "cm-col-hide-md";
  return null;
}

export function compactTable({
  columns = [],
  rows = [],
  rowKey = "id",
  selectedKey,
  selectable = false,
  selectedKeys,
  onSelectChange,
  onRowClick,
  sortBy,
  sortDir = "asc",
  onSort,
  label,
  emptyNode,
  emptyText,
} = {}) {
  const columnList = Array.isArray(columns) ? columns : [];
  const rowList = Array.isArray(rows) ? rows : [];
  const keyOf = typeof rowKey === "function"
    ? rowKey
    : (row) => {
        if (!row) return undefined;
        if (rowKey) {
          const value = row[rowKey];
          if (value !== undefined && value !== null) return value;
        }
        return row.key !== undefined ? row.key : row.id;
      };
  const keyString = (value) => textOf(value);

  const initialKeys = selectedKeys instanceof Set ? Array.from(selectedKeys) : Array.isArray(selectedKeys) ? selectedKeys : [];
  const selected = new Set(initialKeys);

  const hasKey = (key) => {
    if (selected.has(key)) return true;
    const probe = keyString(key);
    for (const entry of selected) if (keyString(entry) === probe) return true;
    return false;
  };
  const addKey = (key) => {
    if (!hasKey(key)) selected.add(key);
  };
  const removeKey = (key) => {
    const probe = keyString(key);
    for (const entry of selected) {
      if (keyString(entry) === probe) {
        selected.delete(entry);
        return;
      }
    }
  };

  const wrap = el("div", { class: "cm-table-wrap" });
  const table = el("table", {
    class: cls("cm-table", "cm-table-compact", onRowClick && "cm-table-clickable"),
    "aria-label": label ? textOf(label) : undefined,
  });

  const totalColumns = columnList.length + (selectable ? 1 : 0);
  const thead = el("thead", { class: "cm-table-head" });
  const headRow = el("tr", { class: "cm-table-head-row" });
  let headerBox = null;

  if (selectable) {
    headerBox = el("input", { class: "cm-check-input", type: "checkbox", "aria-label": "全选当前列表" });
    headRow.append(
      el("th", { scope: "col", class: "cm-select-cell" }, el("label", { class: "cm-check" }, headerBox)),
    );
  }

  function handleSort(column) {
    if (!column || column.key === undefined || typeof onSort !== "function") return;
    const active = sortBy !== undefined && keyString(sortBy) === keyString(column.key);
    let next = "asc";
    if (active) next = String(sortDir) === "asc" ? "desc" : "asc";
    else if (column.defaultSortDir === "desc") next = "desc";
    onSort(column.key, next, column);
  }

  for (const column of columnList) {
    if (!column) continue;
    const active = sortBy !== undefined && column.key !== undefined && keyString(sortBy) === keyString(column.key);
    const sortable = typeof onSort === "function" && column.key !== undefined && column.sortable !== false;
    const direction = String(sortDir) === "desc" ? "desc" : "asc";
    const th = el("th", {
      scope: "col",
      class: cls(hideClass(column.hideBelow), column.mono && "cm-mono", column.className),
      "data-align": column.align === "right" ? "end" : column.align === "center" ? "center" : column.align === "left" ? "start" : undefined,
      style: column.width ? { width: column.width } : undefined,
      title: column.title === undefined ? undefined : textOf(column.title),
      "aria-sort": sortable ? (active ? (direction === "desc" ? "descending" : "ascending") : "none") : undefined,
    });
    const labelNode = isNode(column.label)
      ? column.label
      : el("span", { class: "cm-th-label" }, textOf(column.label));
    if (sortable) {
      const indicator = el(
        "span",
        { class: cls("cm-sort-icon", active && "is-active"), "aria-hidden": "true" },
        icon(active && direction === "desc" ? "chevron-down" : "chevron-up", 13),
      );
      const sortBtn = el(
        "button",
        {
          class: "cm-sort",
          type: "button",
          "aria-label": isNode(column.label) ? "排序" : `按${textOf(column.label)}排序`,
        },
        labelNode,
        indicator,
      );
      sortBtn.addEventListener("click", () => handleSort(column));
      th.append(sortBtn);
    } else {
      th.append(labelNode);
    }
    headRow.append(th);
  }

  thead.append(headRow);

  const tbody = el("tbody");

  const applyRowSelection = (tr, key) => {
    const singleMatch =
      selectedKey !== undefined && selectedKey !== null && keyString(selectedKey) === keyString(key);
    const on = singleMatch || (selectable && hasKey(key));
    if (on) {
      tr.dataset.selected = "true";
      tr.setAttribute("aria-selected", "true");
      tr.classList.add("is-selected");
    } else {
      delete tr.dataset.selected;
      tr.removeAttribute("aria-selected");
      tr.classList.remove("is-selected");
    }
    return on;
  };

  const notifySelection = () => {
    if (typeof onSelectChange === "function") onSelectChange(Array.from(selected));
  };

  const syncHeader = () => {
    if (!headerBox) return;
    let count = 0;
    rowList.forEach((row, index) => {
      if (hasKey(keyOf(row, index))) count += 1;
    });
    headerBox.checked = rowList.length > 0 && count === rowList.length;
    headerBox.indeterminate = count > 0 && count < rowList.length;
    headerBox.disabled = rowList.length === 0;
  };

  if (headerBox) {
    headerBox.addEventListener("change", () => {
      const checked = headerBox.checked;
      rowList.forEach((row, index) => {
        const key = keyOf(row, index);
        if (checked) addKey(key);
        else removeKey(key);
      });
      Array.from(tbody.children).forEach((tr, index) => {
        if (index >= rowList.length) return;
        applyRowSelection(tr, keyOf(rowList[index], index));
        const box = tr.querySelector("input.cm-check-input");
        if (box) box.checked = checked;
      });
      syncHeader();
      notifySelection();
    });
  }

  rowList.forEach((row, index) => {
    const key = keyOf(row, index);
    const tr = el("tr", {
      dataset: { rowKey: keyString(key) },
      tabindex: onRowClick ? "0" : undefined,
    });
    applyRowSelection(tr, key);

    if (onRowClick) {
      const activate = (event) => {
        const target = event.target;
        if (isNode(target) && typeof target.closest === "function" && target.closest(INTERACTIVE_SELECTOR)) return;
        onRowClick(row, index, event);
      };
      tr.addEventListener("click", activate);
      tr.addEventListener("keydown", (event) => {
        if (event.key !== "Enter") return;
        const target = event.target;
        if (isNode(target) && typeof target.closest === "function" && target.closest(INTERACTIVE_SELECTOR)) return;
        event.preventDefault();
        onRowClick(row, index, event);
      });
    }

    if (selectable) {
      const box = el("input", {
        class: "cm-check-input",
        type: "checkbox",
        checked: hasKey(key),
        "aria-label": `选择第 ${index + 1} 行`,
      });
      box.addEventListener("change", () => {
        if (box.checked) addKey(key);
        else removeKey(key);
        applyRowSelection(tr, key);
        syncHeader();
        notifySelection();
      });
      tr.append(el("td", { class: "cm-select-cell" }, el("label", { class: "cm-check" }, box)));
    }

    for (const column of columnList) {
      if (!column) continue;
      const td = el("td", {
        class: cls(hideClass(column.hideBelow), column.mono && "cm-mono", column.cellClass),
        "data-align": column.align === "right" ? "end" : column.align === "center" ? "center" : column.align === "left" ? "start" : undefined,
        title: typeof column.titleOf === "function" ? column.titleOf(row, index) : undefined,
      });
      const rendered = typeof column.render === "function" ? column.render(row, index) : column.key ? row[column.key] : undefined;
      if (isNode(rendered)) {
        td.append(rendered);
      } else if (rendered === null || rendered === undefined || rendered === "") {
        td.classList.add("cm-cell-muted");
        td.textContent = "—";
      } else {
        td.textContent = String(rendered);
      }
      tr.append(td);
    }

    tbody.append(tr);
  });

  if (rowList.length === 0) {
    const cell = el("td", { class: "cm-table-empty", colspan: String(totalColumns) });
    if (emptyNode) cell.append(emptyNode);
    else cell.textContent = emptyText ? textOf(emptyText) : "暂无数据";
    tbody.append(el("tr", { class: "cm-table-empty-row" }, cell));
  }

  syncHeader();
  table.append(thead, tbody);
  wrap.append(table);
  wrap.table = table;
  wrap.tbody = tbody;
  wrap.getSelectedKeys = () => Array.from(selected);
  wrap.clearSelection = () => {
    selected.clear();
    Array.from(tbody.children).forEach((tr, index) => {
      if (index >= rowList.length) return;
      applyRowSelection(tr, keyOf(rowList[index], index));
      const box = tr.querySelector("input.cm-check-input");
      if (box) box.checked = false;
    });
    syncHeader();
    notifySelection();
  };
  return wrap;
}

/* -------------------------------------------------------------------------- */
/* splitWorkspace — wide side-by-side, narrow sequential detail subview       */
/* -------------------------------------------------------------------------- */

export function splitWorkspace({
  listPane,
  detailPane,
  detailOpen = false,
  detailTitle = "",
  onCloseDetail,
  wide,
  className,
} = {}) {
  // Visual layout lives in style.css (container queries decide side-by-side vs
  // sequential). The measured width here only drives focus hand-off.
  const state = {
    open: Boolean(detailOpen),
    expanded: false,
    stacked: wide === true ? false : wide === false ? true : false,
  };

  const root = el("div", { class: cls("cm-split", className) });

  const listWrap = el("div", { class: "cm-split-list", tabindex: "-1" });
  appendChildren(listWrap, [listPane]);

  const backBtn = el("button", { class: "cm-split-back", type: "button" }, icon("arrow-left", 14), el("span", null, "返回"));
  backBtn.addEventListener("click", () => closeDetail());

  const headTitle = el("h2", { class: "cm-detail-title", style: { margin: "6px 10px 10px" } }, textOf(detailTitle));

  const detailWrap = el("div", {
    class: "cm-split-detail",
    tabindex: "-1",
    role: "region",
    "aria-label": detailTitle ? textOf(detailTitle) : "详情",
  });
  detailWrap.append(backBtn, headTitle);
  appendChildren(detailWrap, [detailPane]);

  root.append(listWrap, detailWrap);

  function sync() {
    const { open, expanded, stacked } = state;
    root.classList.toggle("is-detail-open", open);
    root.classList.toggle("is-detail-expanded", open && expanded);
    root.classList.toggle("is-stacked", stacked);
    root.dataset.detailOpen = open ? "true" : "false";
    root.dataset.stacked = stacked ? "true" : "false";
    // The narrow-mode header (back + title) is redundant beside a split pane.
    headTitle.hidden = !stacked;
  }

  function setDetailOpen(open, options = {}) {
    const focus = options.focus !== false;
    state.open = Boolean(open);
    if (!state.open) state.expanded = false;
    sync();
    if (!focus || !state.stacked) return;
    focusNode(state.open ? detailWrap : listWrap);
  }

  function setExpanded(expanded) {
    state.expanded = Boolean(expanded);
    sync();
  }

  function closeDetail() {
    setDetailOpen(false);
    if (typeof onCloseDetail === "function") onCloseDetail();
  }

  // The selection changes what the narrow-mode header should say.
  function setDetailTitle(next) {
    const label = textOf(next);
    headTitle.textContent = label;
    detailWrap.setAttribute("aria-label", label || "详情");
  }

  function measure() {
    const width = root.clientWidth || (typeof root.getBoundingClientRect === "function" ? root.getBoundingClientRect().width : 0);
    if (!width) return;
    const stacked = width < 960;
    if (stacked !== state.stacked) {
      state.stacked = stacked;
      sync();
    }
  }

  let observer = null;
  if (typeof ResizeObserver !== "undefined") {
    observer = new ResizeObserver(() => measure());
    observer.observe(root);
  }
  if (typeof window !== "undefined") window.addEventListener("resize", measure, { passive: true });

  sync();
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(measure);
  else setTimeout(measure, 0);

  const api = {
    root,
    listPane: listWrap,
    detailPane: detailWrap,
    setDetailOpen,
    setExpanded,
    setDetailTitle,
    closeDetail,
    destroy() {
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      if (typeof window !== "undefined") window.removeEventListener("resize", measure);
    },
  };
  root.setDetailOpen = setDetailOpen;
  root.setExpanded = setExpanded;
  root.setDetailTitle = setDetailTitle;
  root.closeDetail = closeDetail;
  root.listPane = listWrap;
  root.detailPane = detailWrap;
  return api;
}

/* -------------------------------------------------------------------------- */
/* Dialogs                                                                    */
/* -------------------------------------------------------------------------- */

const DIALOG_FOCUSABLE = "button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])";

/**
 * Native `<dialog>` modal. `actions` accepts descriptors
 * ({ label, variant, icon, onClick(dialog), disabled }) or raw button nodes.
 * Focus returns to the element that opened the dialog when it closes.
 */
/**
 * Fire the `close` event on engines whose <dialog> implements showModal() but
 * not close(), so teardown, focus return and promise settlement stay identical.
 */
function dispatchCloseEvent(dialog) {
  try {
    const view = dialog.ownerDocument && dialog.ownerDocument.defaultView;
    const EventCtor = view && typeof view.Event === "function" ? view.Event : null;
    if (EventCtor) {
      dialog.dispatchEvent(new EventCtor("close"));
      return;
    }
    const legacy = dialog.ownerDocument.createEvent("Event");
    legacy.initEvent("close", false, false);
    dialog.dispatchEvent(legacy);
  } catch (error) {
    // No usable event constructor: at least take the node out of the flow.
    dialog.remove();
  }
}

export function openDialog({ title, subtitle, help, body, actions = [], wide = false, initialFocus, onClose, className } = {}) {
  const titleId = uid("dialog-title");
  const subtitleId = subtitle ? uid("dialog-subtitle") : undefined;
  const dialog = el("dialog", {
    class: cls("cm-dialog", wide && "cm-dialog-wide", className),
    "aria-labelledby": titleId,
    "aria-describedby": subtitleId,
  });

  const closeBtn = button("", {
    variant: "ghost",
    icon: "x",
    ariaLabel: "关闭对话框",
    compact: true,
    className: "cm-dialog-close",
  });

  const titleNode = el("h2", { class: "cm-dialog-title", id: titleId }, isNode(title) ? title : textOf(title));
  const helpNode = help
    ? helpTip(help, typeof title === "string" ? title : isNode(title) ? title.textContent || "" : "")
    : null;
  const heading = el(
    "div",
    { class: "cm-dialog-heading" },
    helpNode ? el("div", { class: "cm-heading-with-help" }, titleNode, helpNode) : titleNode,
    subtitle ? el("p", { class: "cm-dialog-subtitle", id: subtitleId }, isNode(subtitle) ? subtitle : textOf(subtitle)) : null,
  );
  const header = el("div", { class: "cm-dialog-header" }, heading, closeBtn);

  const bodyEl = el("div", { class: "cm-dialog-body" });
  if (isNode(body)) bodyEl.append(body);
  else if (Array.isArray(body)) appendChildren(bodyEl, body);
  else if (body !== undefined && body !== null && String(body) !== "") {
    bodyEl.append(el("p", { class: "cm-dialog-message" }, textOf(body)));
  }

  const footer = el("div", { class: "cm-dialog-footer" });
  const handle = {
    root: dialog,
    dialog,
    body: bodyEl,
    footer,
    close(value) {
      const result = value === undefined ? "" : String(value);
      if (typeof dialog.close === "function") {
        if (dialog.open) dialog.close(result);
        else dialog.remove();
        return;
      }
      // Environments without HTMLDialogElement.close() still need the same
      // bookkeeping: set the return value, drop the open attribute, notify.
      dialog.returnValue = result;
      const wasOpen = dialog.hasAttribute("open");
      dialog.removeAttribute("open");
      if (wasOpen) dispatchCloseEvent(dialog);
      else dialog.remove();
    },
  };
  closeBtn.addEventListener("click", () => handle.close(""));
  for (const action of Array.isArray(actions) ? actions : []) {
    if (!action) continue;
    if (isNode(action)) {
      footer.append(action);
      continue;
    }
    footer.append(
      button(action.label, {
        variant: action.variant || "secondary",
        icon: action.icon,
        disabled: action.disabled,
        loading: action.loading,
        onClick: () => {
          if (typeof action.onClick === "function") action.onClick(handle);
          else handle.close(action.value === undefined ? "" : action.value);
        },
      }),
    );
  }
  if (footer.childElementCount === 0) footer.remove();

  dialog.append(header, bodyEl, footer);

  const previousFocus = typeof document !== "undefined" ? document.activeElement : null;
  let closed = false;
  dialog.addEventListener("close", () => {
    if (closed) return;
    closed = true;
    const returnValue = dialog.returnValue;
    dialog.remove();
    if (previousFocus && previousFocus.isConnected && typeof previousFocus.focus === "function") focusNode(previousFocus);
    if (typeof onClose === "function") onClose(returnValue);
  });

  function resolveInitialFocus() {
    if (typeof initialFocus === "function") return initialFocus(dialog);
    if (typeof initialFocus === "string") {
      const node = dialog.querySelector(initialFocus);
      if (node) return node;
    }
    if (isNode(initialFocus)) return initialFocus;
    return (
      bodyEl.querySelector("input:not([disabled]), select:not([disabled]), textarea:not([disabled])") ||
      footer.querySelector("button:not([disabled])") ||
      dialog.querySelector(DIALOG_FOCUSABLE) ||
      closeBtn
    );
  }

  function applyInitialFocus() {
    if (!dialog.open) return;
    const target = resolveInitialFocus();
    if (target) focusNode(target);
  }

  document.body.append(dialog);
  if (typeof dialog.showModal === "function") dialog.showModal();
  else dialog.setAttribute("open", "");
  // Apply focus immediately and once more after layout so dialogs reliably
  // start on the safe action rather than the first focusable node in the DOM.
  applyInitialFocus();
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(applyInitialFocus);
  else setTimeout(applyInitialFocus, 0);

  return handle;
}

/**
 * Confirmation prompt. Initial focus always lands on the cancel button.
 * With `checkbox` the result is `{ confirmed, checked }`, otherwise a boolean.
 */
export function confirmDialog({
  title = "确认操作",
  message,
  confirmLabel = "确认",
  cancelLabel = "取消",
  danger = false,
  checkbox,
  details,
} = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let checkInput = null;
    const hasCheckbox = Boolean(checkbox);
    const finish = (confirmed) => {
      if (settled) return;
      settled = true;
      resolve(hasCheckbox ? { confirmed: Boolean(confirmed), checked: Boolean(checkInput && checkInput.checked) } : Boolean(confirmed));
    };

    const body = el("div", { class: "cm-dialog-message" });
    if (isNode(message)) body.append(message);
    else if (Array.isArray(message)) appendChildren(body, message);
    else if (message !== undefined && message !== null && String(message) !== "") {
      body.append(el("p", { class: "cm-dialog-message" }, textOf(message)));
    }

    if (hasCheckbox) {
      const config = typeof checkbox === "object" ? checkbox : { label: textOf(checkbox) };
      checkInput = el("input", {
        class: "cm-check-input",
        type: "checkbox",
        id: uid("confirm-check"),
        checked: Boolean(config.defaultChecked),
      });
      body.append(
        el(
          "label",
          { class: "cm-check cm-dialog-check", for: checkInput.id },
          checkInput,
          el("span", null, textOf(config.label)),
        ),
      );
    }

    if (details) {
      body.append(
        el(
          "details",
          null,
          el("summary", null, "详细信息"),
          el("pre", { class: "cm-feedback-details" }, formatDetails(details)),
        ),
      );
    }

    const cancelBtn = button(cancelLabel, { variant: "secondary" });
    const confirmBtn = button(confirmLabel, { variant: danger ? "danger" : "primary" });

    const handle = openDialog({
      title,
      body,
      actions: [cancelBtn, confirmBtn],
      initialFocus: () => cancelBtn,
      onClose: () => finish(false),
    });

    cancelBtn.addEventListener("click", () => {
      finish(false);
      handle.close("cancel");
    });
    confirmBtn.addEventListener("click", () => {
      finish(true);
      handle.close("confirm");
    });
  });
}

/* -------------------------------------------------------------------------- */
/* showDiff                                                                   */
/* -------------------------------------------------------------------------- */

const MAX_DIFF_ROWS = 1500;

export function showDiff({ title = "差异对比", oldText = "", newText = "", leftLabel = "基线", rightLabel = "当前编辑" } = {}) {
  const lines = diffLines(oldText, newText);
  const stats = diffStats(lines);

  const content = el("div", { class: "cm-diff" });
  content.append(
    el(
      "div",
      { class: "cm-diff-head" },
      el("span", null, `${textOf(leftLabel)} → ${textOf(rightLabel)}`),
      el(
        "span",
        { class: "cm-diff-stats" },
        el("span", { class: "cm-diff-stat-added" }, `+${stats.added}`),
        el("span", { class: "cm-diff-stat-removed" }, `−${stats.removed}`),
        el("span", { class: "cm-muted" }, `共 ${lines.length} 行`),
      ),
    ),
  );

  if (stats.added === 0 && stats.removed === 0) {
    content.append(emptyState({ title: "没有差异", body: "内容与基线完全一致。", icon: "check-circle" }));
  } else {
    const view = el("div", { class: "cm-diff-body", role: "region", "aria-label": "行级差异" });
    for (const line of lines.slice(0, MAX_DIFF_ROWS)) {
      const type = line.type === "add" ? "add" : line.type === "del" ? "del" : "same";
      view.append(
        el(
          "div",
          { class: cls("cm-diff-line", type) },
          el("span", { class: "cm-diff-gutter" }, line.oldLine === null || line.oldLine === undefined ? "" : String(line.oldLine)),
          el("span", { class: "cm-diff-gutter" }, line.newLine === null || line.newLine === undefined ? "" : String(line.newLine)),
          el("span", { class: "cm-diff-text" }, `${type === "add" ? "+" : type === "del" ? "−" : " "}${line.text === "" ? " " : String(line.text)}`),
        ),
      );
    }
    content.append(view);
    if (lines.length > MAX_DIFF_ROWS) {
      content.append(
        el("div", { class: "cm-caption", style: { padding: "6px 10px" } }, `内容共 ${lines.length} 行，仅显示前 ${MAX_DIFF_ROWS} 行。`),
      );
    }
  }

  const closeBtn = button("关闭", { variant: "secondary" });
  const handle = openDialog({
    title,
    body: content,
    actions: [closeBtn],
    wide: true,
    initialFocus: () => closeBtn,
  });
  closeBtn.addEventListener("click", () => handle.close());
  // Returning the dialog handle lets views close the comparison on teardown.
  return handle;
}

/* -------------------------------------------------------------------------- */
/* Form fields                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Hint + error wiring. Hints are promoted to a `helpTip` bubble pinned to the
 * field's label row, so they no longer reserve a line under the control.
 * Errors always stay inline below the control.
 */
function attachMessages(control, root, opts = {}, heading = null, alwaysVisible = false) {
  let hintEl = null;
  let errorEl = null;

  const sync = () => {
    const ids = [];
    if (hintEl) ids.push(hintEl.tipId);
    if (errorEl) ids.push(errorEl.id);
    if (ids.length > 0) control.setAttribute("aria-describedby", ids.join(" "));
    else control.removeAttribute("aria-describedby");
  };

  const setHint = (text) => {
    if (hintEl) {
      hintEl.remove();
      hintEl = null;
    }
    const message = text === undefined || text === null ? "" : textOf(text);
    if (message !== "" && heading) {
      hintEl = helpTip(message, typeof opts.label === "string" ? opts.label : "");
      heading.append(hintEl);
    }
    if (heading && !alwaysVisible) heading.hidden = !opts.label && !hintEl;
    sync();
  };

  const setError = (text) => {
    if (errorEl) {
      errorEl.remove();
      errorEl = null;
      root.classList.remove("cm-field-invalid");
      control.removeAttribute("aria-invalid");
    }
    const message = text === undefined || text === null ? "" : textOf(text);
    if (message !== "") {
      errorEl = el("p", { class: "cm-field-error", id: uid("field-error"), role: "alert" }, message);
      root.append(errorEl);
      root.classList.add("cm-field-invalid");
      control.setAttribute("aria-invalid", "true");
    }
    sync();
  };

  return { setHint, setError };
}

/** Label row + control + inline errors. The returned node is also the root. */
function fieldShell(control, opts = {}, focusTarget) {
  const target = focusTarget || control;
  const controlId = opts.id || target.id || uid("field");
  target.id = controlId;

  const root = el("div", { class: cls("cm-field", opts.className) });
  const heading = el("div", { class: "cm-field-heading" });
  if (opts.label) {
    heading.append(
      el(
        "label",
        { class: "cm-field-label", for: controlId },
        isNode(opts.label) ? opts.label : textOf(opts.label),
        opts.required ? el("span", { class: "cm-field-required", "aria-hidden": "true" }, " *") : null,
      ),
    );
  }
  heading.hidden = !opts.label;
  root.append(heading, control);

  const messages = attachMessages(target, root, opts, heading);
  if (opts.hint) messages.setHint(opts.hint);
  if (opts.error) messages.setError(opts.error);

  Object.assign(root, {
    root,
    control: target,
    setHint: messages.setHint,
    setError: messages.setError,
    getValue: () => target.value,
    setValue: (next) => {
      target.value = textOf(next);
    },
  });
  return root;
}

export function inputField(opts = {}) {
  const {
    value = "",
    type = "text",
    placeholder,
    maxLength,
    min,
    max,
    step,
    pattern,
    inputMode,
    autocomplete = "off",
    onInput,
    onChange,
    onKeydown,
    disabled = false,
    readOnly = false,
    mono = false,
    name,
    spellcheck = false,
    icon: leadingIcon,
    suffix,
    ariaLabel,
    inputClassName,
  } = opts;

  const input = el("input", {
    class: cls("cm-control", mono && "cm-mono", inputClassName),
    type,
    value,
    placeholder,
    required: opts.required,
    maxlength: maxLength,
    min,
    max,
    step,
    pattern,
    inputmode: inputMode,
    autocomplete,
    disabled,
    readonly: readOnly,
    spellcheck,
    name,
    "aria-label": ariaLabel,
  });

  let control = input;
  if (leadingIcon || suffix) {
    control = el("div", { class: "cm-input-wrap", style: { position: "relative", display: "flex", alignItems: "center", minWidth: "0" } });
    if (leadingIcon) {
      const glyph = el("span", { class: "cm-input-icon", "aria-hidden": "true" }, icon(leadingIcon, 15));
      glyph.style.position = "absolute";
      glyph.style.left = "10px";
      glyph.style.display = "inline-flex";
      glyph.style.color = "var(--godesk-muted)";
      glyph.style.pointerEvents = "none";
      control.append(glyph);
      input.style.paddingInlineStart = "30px";
    }
    control.append(input);
    if (suffix) {
      const suffixEl = el("span", { class: "cm-input-suffix" }, isNode(suffix) ? suffix : textOf(suffix));
      suffixEl.style.position = "absolute";
      suffixEl.style.right = "10px";
      suffixEl.style.color = "var(--godesk-muted)";
      suffixEl.style.fontSize = "0.75rem";
      suffixEl.style.pointerEvents = "none";
      control.append(suffixEl);
      input.style.paddingInlineEnd = "34px";
    }
  }

  if (typeof onInput === "function") input.addEventListener("input", () => onInput(input.value, input));
  if (typeof onChange === "function") input.addEventListener("change", () => onChange(input.value, input));
  if (typeof onKeydown === "function") input.addEventListener("keydown", onKeydown);

  return fieldShell(control, opts, input);
}

export function textareaField(opts = {}) {
  const {
    value = "",
    rows = 4,
    placeholder,
    maxLength,
    onInput,
    onChange,
    disabled = false,
    readOnly = false,
    mono = false,
    name,
    resize,
    ariaLabel,
    inputClassName,
  } = opts;

  const textarea = el("textarea", {
    class: cls("cm-control cm-textarea", mono && "cm-mono", inputClassName),
    rows,
    placeholder,
    required: opts.required,
    maxlength: maxLength,
    disabled,
    readonly: readOnly,
    name,
    spellcheck: "false",
    "aria-label": ariaLabel,
  });
  textarea.value = textOf(value);
  if (resize) textarea.style.resize = resize;

  if (typeof onInput === "function") textarea.addEventListener("input", () => onInput(textarea.value, textarea));
  if (typeof onChange === "function") textarea.addEventListener("change", () => onChange(textarea.value, textarea));

  return fieldShell(textarea, opts, textarea);
}

export function selectField(opts = {}) {
  const { options = [], value, onChange, disabled = false, name, placeholder, inputClassName } = opts;
  const select = el("select", {
    class: cls("cm-control cm-select", inputClassName),
    disabled,
    name,
    required: opts.required,
    "aria-label": opts.ariaLabel,
  });

  if (placeholder) select.append(el("option", { value: "", disabled: true }, textOf(placeholder)));
  for (const option of Array.isArray(options) ? options : []) {
    if (option === null || option === undefined) continue;
    const optionValue = typeof option === "string" ? option : option && option.value !== undefined ? option.value : "";
    const optionLabel = typeof option === "string" ? option : option && option.label !== undefined ? option.label : optionValue;
    select.append(el("option", { value: textOf(optionValue), disabled: Boolean(option && option.disabled) }, textOf(optionLabel)));
  }
  if (value !== undefined && value !== null) select.value = String(value);

  if (typeof onChange === "function") select.addEventListener("change", () => onChange(select.value, select));
  return fieldShell(select, opts, select);
}

export function checkboxField(opts = {}) {
  const {
    label,
    checked = false,
    onChange,
    disabled = false,
    name,
    className,
    hint,
    error,
    id,
    ariaLabel,
  } = opts;

  const input = el("input", {
    class: "cm-check-input",
    type: "checkbox",
    id: id || uid("check"),
    checked: Boolean(checked),
    disabled,
    name,
    "aria-label": ariaLabel,
  });
  if (typeof onChange === "function") input.addEventListener("change", () => onChange(input.checked, input));

  const root = el("div", { class: cls("cm-field", className) });
  const heading = el("div", { class: "cm-field-heading" });
  heading.append(
    el(
      "label",
      { class: "cm-check", for: input.id },
      input,
      el("span", null, isNode(label) ? label : textOf(label)),
    ),
  );
  root.append(heading);

  const messages = attachMessages(input, root, opts, heading, true);
  if (hint) messages.setHint(hint);
  if (error) messages.setError(error);

  Object.assign(root, {
    root,
    control: input,
    setHint: messages.setHint,
    setError: messages.setError,
    getValue: () => input.checked,
    setValue: (next) => {
      input.checked = Boolean(next);
    },
  });
  return root;
}

export function switchField(opts = {}) {
  const {
    label,
    checked = false,
    onChange,
    disabled = false,
    name,
    className,
    hint,
    error,
    id,
    ariaLabel,
  } = opts;

  const input = el("input", {
    class: "cm-switch-input",
    type: "checkbox",
    id: id || uid("switch"),
    checked: Boolean(checked),
    disabled,
    name,
    role: "switch",
    "aria-label": ariaLabel,
    // Native control stays in the a11y tree, visually replaced by the track.
    style: { position: "absolute", width: "1px", height: "1px", opacity: "0", margin: "0", pointerEvents: "none" },
  });
  if (typeof onChange === "function") input.addEventListener("change", () => onChange(input.checked, input));

  const root = el("div", { class: cls("cm-field", className) });
  const heading = el("div", { class: "cm-field-heading" });
  heading.append(
    el(
      "label",
      { class: "cm-switch", for: input.id, style: { position: "relative" } },
      input,
      el("span", { class: "cm-switch-track", "aria-hidden": "true" }, el("span", { class: "cm-switch-thumb" })),
      el("span", null, isNode(label) ? label : textOf(label)),
    ),
  );
  root.append(heading);

  const messages = attachMessages(input, root, opts, heading, true);
  if (hint) messages.setHint(hint);
  if (error) messages.setError(error);

  Object.assign(root, {
    root,
    control: input,
    setHint: messages.setHint,
    setError: messages.setError,
    getValue: () => input.checked,
    setValue: (next) => {
      input.checked = Boolean(next);
    },
  });
  return root;
}

const TONE_VARS = {
  accent: "--godesk-accent",
  success: "--godesk-success",
  warning: "--godesk-warning",
  danger: "--godesk-danger",
  info: "--godesk-info",
  neutral: "--godesk-muted",
};

function toneColor(tone, fallback = "accent") {
  const key = Object.prototype.hasOwnProperty.call(TONE_VARS, tone) ? tone : fallback;
  return `var(${TONE_VARS[key]}, var(--godesk-accent))`;
}

/* -------------------------------------------------------------------------- */
/* metricSparkline — pure SVG trend with a pointer readout                    */
/* -------------------------------------------------------------------------- */

function normalizeSeries(input) {
  const list = Array.isArray(input) ? input : [];
  const out = [];
  for (const value of list) {
    const number = Number(value);
    if (Number.isFinite(number)) out.push(number);
  }
  return out;
}

function seriesMax(candidate, list) {
  const number = Number(candidate);
  if (Number.isFinite(number) && number > 0) return number;
  let peak = 0;
  for (const value of list) if (value > peak) peak = value;
  if (peak <= 0) return 100;
  return peak * 1.05;
}

export function metricSparkline({ values = [], max = 100, unit = "%", label = "", tone = "accent", height = 72 } = {}) {
  const root = el("div", { class: "cm-sparkline", role: "img", "aria-label": "暂无数据", dataset: { tone } });
  root.style.setProperty("--cm-spark-tone", toneColor(tone));

  const head = el("div", { class: "cm-row", style: { justifyContent: "space-between", alignItems: "baseline" } });
  if (label) head.append(el("span", { class: "cm-caption" }, textOf(label)));
  const valueEl = el("span", { class: "cm-sparkline-value", style: { color: "var(--godesk-fg)" } }, "—");
  head.append(valueEl);

  const plot = el("div", { class: "cm-sparkline-plot", style: { position: "relative" } });

  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "cm-sparkline-svg");
  svg.setAttribute("viewBox", "0 0 100 100");
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const plotHeight = Number.isFinite(Number(height)) ? Number(height) : 72;
  svg.style.display = "block";
  svg.style.width = "100%";
  svg.style.height = `${plotHeight}px`;

  const crosshair = el("span", { class: "cm-sparkline-crosshair", "aria-hidden": "true" });
  crosshair.style.position = "absolute";
  crosshair.style.top = "0";
  crosshair.style.bottom = "0";
  crosshair.style.width = "1px";
  crosshair.style.background = "var(--godesk-divider)";
  crosshair.style.pointerEvents = "none";
  crosshair.style.display = "none";

  const dot = el("span", { class: "cm-sparkline-dot", "aria-hidden": "true" });
  dot.style.position = "absolute";
  dot.style.width = "6px";
  dot.style.height = "6px";
  dot.style.marginLeft = "-3px";
  dot.style.marginTop = "-3px";
  dot.style.borderRadius = "50%";
  dot.style.background = "var(--cm-spark-tone)";
  dot.style.pointerEvents = "none";
  dot.style.display = "none";

  const tip = el("span", { class: "cm-sparkline-tip" });
  tip.style.position = "absolute";
  tip.style.transform = "translate(-50%, -100%)";
  tip.style.padding = "2px 6px";
  tip.style.borderRadius = "4px";
  tip.style.fontSize = "12px";
  tip.style.lineHeight = "16px";
  tip.style.whiteSpace = "nowrap";
  tip.style.pointerEvents = "none";
  tip.style.background = "var(--godesk-raised)";
  tip.style.border = "1px solid var(--godesk-border)";
  tip.style.color = "var(--godesk-fg)";
  tip.style.display = "none";

  const emptyEl = el("div", { class: "cm-caption", style: { padding: "20px 0", textAlign: "center" } }, "暂无数据");

  plot.append(svg, crosshair, dot, tip);
  root.append(head, plot);

  const PAD_X = 2;
  const PAD_Y = 8;
  const gradientId = uid("spark-gradient");

  let series = normalizeSeries(values);
  let maxValue = seriesMax(max, series);
  let points = [];
  let latest = null;

  function geometry(list, ceiling) {
    const count = list.length;
    if (count === 0) return [];
    const innerW = 100 - PAD_X * 2;
    const innerH = 100 - PAD_Y * 2;
    const yFor = (value) => {
      const ratio = Math.min(1, Math.max(0, ceiling > 0 ? value / ceiling : 0));
      return 100 - PAD_Y - ratio * innerH;
    };
    if (count === 1) {
      // A single sample still reads as a trend line rather than a stray dot.
      const y = yFor(list[0]);
      return [
        { x: PAD_X, y, value: list[0] },
        { x: 100 - PAD_X, y, value: list[0] },
      ];
    }
    return list.map((value, index) => ({
      x: PAD_X + (index / (count - 1)) * innerW,
      y: yFor(value),
      value,
    }));
  }

  function roundPath(value) {
    return Math.round(value * 100) / 100;
  }

  function hideOverlay() {
    crosshair.style.display = "none";
    dot.style.display = "none";
    tip.style.display = "none";
  }

  function showAt(index) {
    if (points.length === 0) return;
    const bounded = Math.max(0, Math.min(points.length - 1, index));
    const point = points[bounded];
    const rect = plot.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const left = (point.x / 100) * rect.width;
    const top = (point.y / 100) * rect.height;
    crosshair.style.left = `${left}px`;
    crosshair.style.display = "block";
    dot.style.left = `${left}px`;
    dot.style.top = `${top}px`;
    dot.style.display = "block";
    tip.textContent = `${fmtNumber(point.value)}${unit}`;
    tip.style.display = "block";
    tip.style.visibility = "hidden";
    const tipWidth = tip.offsetWidth || 48;
    const clampedLeft = Math.max(tipWidth / 2 + 2, Math.min(left, rect.width - tipWidth / 2 - 2));
    tip.style.left = `${clampedLeft}px`;
    tip.style.top = `${Math.max(22, top - 10)}px`;
    tip.style.visibility = "";
  }

  function draw() {
    points = geometry(series, maxValue);
    latest = series.length > 0 ? series[series.length - 1] : null;
    hideOverlay();
    svg.replaceChildren();

    if (points.length === 0) {
      svg.style.display = "none";
      if (!emptyEl.isConnected) plot.prepend(emptyEl);
      valueEl.textContent = "—";
      root.setAttribute("aria-label", `${label ? `${textOf(label)}：` : ""}暂无数据`);
      return;
    }
    emptyEl.remove();
    svg.style.display = "block";

    const defs = document.createElementNS(SVG_NS, "defs");
    const gradient = document.createElementNS(SVG_NS, "linearGradient");
    gradient.setAttribute("id", gradientId);
    gradient.setAttribute("x1", "0");
    gradient.setAttribute("y1", "0");
    gradient.setAttribute("x2", "0");
    gradient.setAttribute("y2", "1");
    const stopTop = document.createElementNS(SVG_NS, "stop");
    stopTop.setAttribute("offset", "0%");
    stopTop.style.setProperty("stop-color", "var(--cm-spark-tone)");
    stopTop.style.setProperty("stop-opacity", "0.32");
    const stopBottom = document.createElementNS(SVG_NS, "stop");
    stopBottom.setAttribute("offset", "100%");
    stopBottom.style.setProperty("stop-color", "var(--cm-spark-tone)");
    stopBottom.style.setProperty("stop-opacity", "0");
    gradient.append(stopTop, stopBottom);
    defs.append(gradient);

    const areaPath = `M ${roundPath(points[0].x)} 100 L ${points
      .map((point) => `${roundPath(point.x)} ${roundPath(point.y)}`)
      .join(" L ")} L ${roundPath(points[points.length - 1].x)} 100 Z`;
    const area = document.createElementNS(SVG_NS, "path");
    area.setAttribute("class", "cm-sparkline-area");
    area.setAttribute("d", areaPath);
    area.setAttribute("stroke", "none");
    // Inline url() keeps the gradient while style.css keeps the tone fallback.
    area.style.setProperty("fill", `url(#${gradientId})`);

    const line = document.createElementNS(SVG_NS, "polyline");
    line.setAttribute("class", "cm-sparkline-line");
    line.setAttribute("points", points.map((point) => `${roundPath(point.x)} ${roundPath(point.y)}`).join(" "));
    line.setAttribute("fill", "none");
    line.setAttribute("vector-effect", "non-scaling-stroke");

    svg.append(defs, area, line);

    let peak = series[0];
    let total = 0;
    for (const value of series) {
      if (value > peak) peak = value;
      total += value;
    }
    const average = total / series.length;
    valueEl.textContent = `${fmtNumber(latest)}${unit}`;
    root.setAttribute(
      "aria-label",
      `${label ? `${textOf(label)}，` : ""}共 ${series.length} 个采样点，最新 ${fmtNumber(latest)}${unit}，均值 ${fmtNumber(average)}${unit}，峰值 ${fmtNumber(peak)}${unit}`,
    );
  }

  plot.addEventListener("pointermove", (event) => {
    if (points.length === 0) return;
    const rect = plot.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    showAt(Math.round(ratio * (points.length - 1)));
  });
  plot.addEventListener("pointerleave", hideOverlay);
  plot.addEventListener("pointercancel", hideOverlay);

  root.setValues = (nextValues) => {
    series = normalizeSeries(nextValues);
    maxValue = seriesMax(max, series);
    draw();
  };

  draw();
  return root;
}

/* -------------------------------------------------------------------------- */
/* diskBar — segmented usage bar with reclaimable legend                      */
/* -------------------------------------------------------------------------- */

export function diskBar({ items = [], totalBytes, label, ariaLabel } = {}) {
  const normalized = (Array.isArray(items) ? items : [])
    .filter(Boolean)
    .map((item) => ({
      key: item.key,
      label: item.label === undefined ? textOf(item.key) : textOf(item.label),
      sizeBytes: Math.max(0, Number(item.sizeBytes) || 0),
      reclaimableBytes: Math.max(0, Number(item.reclaimableBytes) || 0),
      tone: typeof item.tone === "string" && item.tone ? item.tone : "accent",
    }));

  const declared = Number(totalBytes);
  const total = Number.isFinite(declared) && declared > 0
    ? declared
    : normalized.reduce((sum, item) => sum + item.sizeBytes, 0);
  const reclaimTotal = normalized.reduce((sum, item) => sum + item.reclaimableBytes, 0);

  const root = el("div", { class: "cm-diskbar", style: { display: "flex", flexDirection: "column", gap: "6px" } });
  if (label) root.append(el("div", { class: "cm-caption" }, textOf(label)));

  if (total <= 0) {
    root.append(el("div", { class: "cm-caption", style: { padding: "10px 0" } }, "暂无可统计的磁盘数据"));
    return root;
  }

  const summary =
    ariaLabel ||
    `${normalized.map((item) => `${item.label} ${fmtBytes(item.sizeBytes)}`).join("，")}；共 ${fmtBytes(total)}，可回收 ${fmtBytes(reclaimTotal)}`;

  const track = el("div", { class: "cm-disk-bar", role: "img", "aria-label": summary });
  for (const item of normalized) {
    const percent = total > 0 ? (item.sizeBytes / total) * 100 : 0;
    if (percent <= 0) continue;
    const segment = el("span", {
      class: "cm-disk-seg",
      dataset: { tone: item.tone },
      "aria-hidden": "true",
      title: `${item.label}：${fmtBytes(item.sizeBytes)}（${fmtPercent(percent, 1)}）`,
    });
    segment.style.width = `${percent}%`;
    segment.style.flex = "0 0 auto";
    track.append(segment);
  }

  const legend = el("ul", { class: "cm-disk-legend" });
  for (const item of normalized) {
    const row = el("li", { class: "cm-disk-legend-item" });
    const swatch = el("span", { class: "cm-disk-swatch", "aria-hidden": "true" });
    swatch.style.background = toneColor(item.tone);
    row.append(swatch, el("span", null, item.label), el("span", { class: "cm-num" }, fmtBytes(item.sizeBytes)));
    if (item.reclaimableBytes > 0) {
      row.append(el("span", { class: "cm-caption" }, `可回收 ${fmtBytes(item.reclaimableBytes)}`));
    }
    legend.append(row);
  }

  root.append(track, legend);
  root.append(
    el(
      "div",
      { class: "cm-row", style: { justifyContent: "space-between" } },
      el("span", { class: "cm-caption" }, `共 ${fmtBytes(total)}`),
      reclaimTotal > 0 ? el("span", { class: "cm-caption" }, `可回收 ${fmtBytes(reclaimTotal)}`) : null,
    ),
  );
  return root;
}

/* -------------------------------------------------------------------------- */
/* codeEditor — gutter, UTF-8 counter, tab indent, diagnostics, dirty state   */
/* -------------------------------------------------------------------------- */

function errorMessage(error) {
  if (!error) return "操作失败，请重试。";
  if (typeof error === "string") return textOf(error);
  if (typeof error.message === "string" && error.message) return textOf(error.message);
  return textOf(error);
}

export function codeEditor({
  value = "",
  baseline,
  language,
  ariaLabel = "内容编辑器",
  readOnly = false,
  onChange,
  onValidate,
  onDiff,
} = {}) {
  const LINE_HEIGHT = 20;
  let current = textOf(value);
  let base = typeof baseline === "string" ? baseline : current;
  let readOnlyState = Boolean(readOnly);

  const api = {};

  const root = el("div", { class: "cm-editor", style: { display: "flex", flexDirection: "column", gap: "6px", minHeight: "0" } });
  root.dataset.dirty = "false";
  root.dataset.diagnostics = "idle";

  // Action buttons appear only when the matching callback is supplied.
  let validateBtn = null;
  let diffBtn = null;

  const tools = el("div", { class: "cm-row" });
  const meta = el("div", { class: "cm-row", style: { gap: "6px" } });

  if (language) meta.append(el("span", { class: "cm-chip" }, textOf(language)));
  const bytesEl = el("span", { class: "cm-caption cm-mono" }, "");
  const dirtyEl = el("span", { class: "cm-badge cm-badge-warning", hidden: true }, "未保存");
  meta.append(bytesEl, dirtyEl);
  const readOnlyBadge = badge("只读", "neutral", { icon: "lock" });
  readOnlyBadge.hidden = !readOnlyState;
  meta.append(readOnlyBadge);

  const toolbar = el("div", { class: "cm-row", style: { justifyContent: "space-between", gap: "8px" } }, tools, meta);

  const gutter = el("pre", { class: "cm-code-gutter", "aria-hidden": "true" });
  gutter.style.margin = "0";
  gutter.style.overflow = "hidden";
  gutter.style.boxSizing = "border-box";
  const gutterInner = el("span", { class: "cm-code-gutter-lines" });
  gutterInner.style.display = "block";
  gutter.append(gutterInner);

  const textarea = el("textarea", {
    class: "cm-code-input",
    spellcheck: "false",
    autocapitalize: "off",
    autocomplete: "off",
    wrap: "off",
    rows: 12,
    readonly: readOnlyState,
    "aria-label": ariaLabel,
  });
  textarea.value = current;
  textarea.style.margin = "0";
  textarea.style.resize = "none";
  textarea.style.boxSizing = "border-box";

  const frame = el("div", { class: "cm-code-editor" }, gutter, textarea);

  const diagSlot = el("ul", { class: "cm-diagnostics", role: "status", "aria-live": "polite" });

  root.append(toolbar, frame, diagSlot);

  function updateGutter() {
    const count = current.split("\n").length;
    const numbers = [];
    for (let i = 1; i <= count; i += 1) numbers.push(String(i));
    gutterInner.textContent = numbers.join("\n");
    updateBytes();
    refreshDirty();
  }

  function updateBytes() {
    bytesEl.textContent = `UTF-8 · ${fmtBytes(byteLength(current))}`;
  }

  function refreshDirty() {
    const dirty = current !== base;
    root.dataset.dirty = dirty ? "true" : "false";
    dirtyEl.hidden = !dirty;
  }

  function clearDiagnostics() {
    diagSlot.replaceChildren();
    root.dataset.diagnostics = "idle";
  }

  function syncScroll() {
    gutter.scrollTop = textarea.scrollTop;
  }

  function afterProgrammaticEdit() {
    textarea.value = current;
    updateGutter();
    syncScroll();
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function jumpToLine(lineNumber) {
    const line = Number(lineNumber);
    if (!Number.isFinite(line) || line < 1) return;
    const lines = current.split("\n");
    const target = Math.min(line, lines.length);
    let offset = 0;
    for (let i = 0; i < target - 1; i += 1) offset += lines[i].length + 1;
    const end = offset + (lines[target - 1] ? lines[target - 1].length : 0);
    textarea.focus({ preventScroll: true });
    if (typeof textarea.setSelectionRange === "function") textarea.setSelectionRange(offset, end);
    const top = Math.max(0, (target - 1) * LINE_HEIGHT - LINE_HEIGHT * 2);
    textarea.scrollTop = top;
    syncScroll();
  }

  function normalizeDiagnostics(input) {
    if (Array.isArray(input)) {
      const errors = [];
      const warnings = [];
      for (const entry of input) {
        if (!entry) continue;
        const severity = String(entry.severity || entry.level || "error").toLowerCase();
        const normalized = { line: entry.line ?? null, message: entry.message ?? entry.text ?? "" };
        if (severity === "warning" || severity === "warn" || severity === "info") warnings.push(normalized);
        else errors.push(normalized);
      }
      return { ok: errors.length === 0, errors, warnings, summary: null };
    }
    if (!input || typeof input !== "object") {
      return { ok: false, errors: [{ line: null, message: "校验未返回有效结果。" }], warnings: [], summary: null };
    }
    const errors = Array.isArray(input.errors) ? input.errors : [];
    const warnings = Array.isArray(input.warnings) ? input.warnings : [];
    return {
      ok: Boolean(input.ok) && errors.length === 0,
      errors,
      warnings,
      summary: input.summary || input.message || null,
    };
  }

  function diagnosticRow(item, tone) {
    const line = Number.isFinite(Number(item && item.line)) ? Number(item.line) : null;
    const message = textOf(item && (item.message || item.text) ? item.message || item.text : item);
    const row = el("li", { class: "cm-diagnostic", dataset: { tone } });
    row.append(el("span", { class: "cm-diagnostic-line" }, line === null ? "全局" : `第 ${line} 行`));
    row.append(el("span", { class: "cm-diagnostic-message" }, message));
    if (line !== null) {
      row.setAttribute("role", "button");
      row.tabIndex = 0;
      row.style.cursor = "pointer";
      row.title = `跳转到第 ${line} 行`;
      row.addEventListener("click", () => jumpToLine(line));
      row.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          jumpToLine(line);
        }
      });
    }
    return row;
  }

  function setDiagnostics(input) {
    const normalized = normalizeDiagnostics(input);
    diagSlot.replaceChildren();
    const { ok, errors, warnings, summary } = normalized;
    root.dataset.diagnostics = errors.length > 0 ? "error" : warnings.length > 0 ? "warning" : ok ? "ok" : "error";

    const statusTone = errors.length > 0 ? "error" : warnings.length > 0 ? "warning" : "success";
    const statusText =
      summary ||
      (errors.length > 0
        ? `校验未通过：${errors.length} 个错误${warnings.length ? `，${warnings.length} 条提示` : ""}`
        : ok
          ? `校验通过${warnings.length ? `，${warnings.length} 条提示` : "，未发现问题"}`
          : "校验未通过");
    diagSlot.append(el("li", { class: "cm-diagnostic", dataset: { tone: statusTone } }, el("span", { class: "cm-diagnostic-message" }, statusText)));

    for (const item of errors) diagSlot.append(diagnosticRow(item, "error"));
    for (const item of warnings) diagSlot.append(diagnosticRow(item, "warning"));
  }

  async function runValidate() {
    if (typeof onValidate !== "function" || !validateBtn) return;
    buttonBusy(validateBtn, true, "校验中");
    try {
      const result = await onValidate(current);
      if (typeof result === "boolean") setDiagnostics({ ok: result, errors: [], warnings: [] });
      else if (result === null || result === undefined) setDiagnostics({ ok: true, errors: [], warnings: [] });
      else setDiagnostics(result);
    } catch (error) {
      setDiagnostics({ ok: false, errors: [{ line: null, message: errorMessage(error) }], warnings: [] });
    } finally {
      buttonBusy(validateBtn, false);
    }
  }

  async function runDiff() {
    if (!diffBtn) return;
    buttonBusy(diffBtn, true, "对比中");
    try {
      let payload = null;
      if (typeof onDiff === "function") payload = await onDiff(current, base);
      showDiff({
        title: payload && payload.title ? payload.title : `差异 · ${language || "内容"}`,
        oldText: (payload && (payload.before ?? payload.oldText)) ?? base,
        newText: (payload && (payload.after ?? payload.newText)) ?? current,
      });
    } catch (error) {
      toast(errorMessage(error), "danger");
    } finally {
      buttonBusy(diffBtn, false);
    }
  }

  if (typeof onValidate === "function") {
    validateBtn = button("校验", { variant: "secondary", compact: true, icon: "check-circle" });
    validateBtn.addEventListener("click", runValidate);
    tools.append(validateBtn);
  }
  if (typeof onDiff === "function") {
    diffBtn = button("查看差异", { variant: "ghost", compact: true, icon: "git-compare" });
    diffBtn.addEventListener("click", runDiff);
    tools.append(diffBtn);
  }

  textarea.addEventListener("input", () => {
    current = textarea.value;
    updateGutter();
    syncScroll();
    if (typeof onChange === "function") onChange(current);
  });
  textarea.addEventListener("scroll", syncScroll);

  textarea.addEventListener("keydown", (event) => {
    if (event.key !== "Tab" || event.defaultPrevented) return;
    if (readOnlyState) return;
    event.preventDefault();
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;

    if (event.shiftKey) {
      // Shift+Tab dedents the current line (or the selected block) by up to two spaces.
      const lineStart = current.lastIndexOf("\n", start - 1) + 1;
      const block = current.slice(lineStart, end);
      let removed = 0;
      const dedented = block.replace(/^ {1,2}/gm, (match) => {
        removed += match.length;
        return "";
      });
      if (removed === 0) return;
      current = current.slice(0, lineStart) + dedented + current.slice(end);
      afterProgrammaticEdit();
      const caret = Math.max(lineStart, start - 2);
      textarea.setSelectionRange(caret, Math.max(caret, end - removed));
      return;
    }

    if (start !== end) {
      const selected = current.slice(start, end);
      const indented = selected.replace(/\n/g, "\n  ");
      current = current.slice(0, start) + "  " + indented + current.slice(end);
      afterProgrammaticEdit();
      textarea.setSelectionRange(start + 2, end + 2 + (indented.length - selected.length));
      return;
    }

    current = current.slice(0, start) + "  " + current.slice(end);
    afterProgrammaticEdit();
    textarea.setSelectionRange(start + 2, start + 2);
  });

  Object.assign(api, {
    root,
    textarea,
    getValue: () => textarea.value,
    setValue: (next) => {
      current = textOf(next);
      afterProgrammaticEdit();
      clearDiagnostics();
    },
    getBaseline: () => base,
    setBaseline: (next) => {
      base = next === undefined ? current : textOf(next);
      refreshDirty();
    },
    setDiagnostics,
    clearDiagnostics,
    isDirty: () => textarea.value !== base,
    focus: () => textarea.focus(),
    setReadOnly: (next) => {
      readOnlyState = Boolean(next);
      textarea.readOnly = readOnlyState;
      readOnlyBadge.hidden = !readOnlyState;
    },
    refreshDirty: () => {
      current = textarea.value;
      refreshDirty();
    },
  });

  Object.assign(root, api);
  updateGutter();
  return root;
}

/* -------------------------------------------------------------------------- */
/* streamConsole — collapsible bottom output dock                             */
/* -------------------------------------------------------------------------- */

const MAX_CONSOLE_LINES = 3000;

function stripAnsi(input) {
  return textOf(input)
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[@-_]/g, "");
}

export function streamConsole({ title = "实时输出", onCancel, onClear, collapsible = true } = {}) {
  let running = false;
  let autoFollow = true;
  const bodyId = uid("console-body");

  const root = el("section", {
    class: "cm-console",
    "aria-label": textOf(title),
    dataset: { open: collapsible ? "false" : "true", state: "idle" },
  });

  const stateDot = el("span", { class: "cm-dot", dataset: { tone: "neutral" }, "aria-hidden": "true" });
  const stateText = el("span", { class: "cm-caption" }, "空闲");
  const titleEl = el("span", { class: "cm-console-title" }, textOf(title));
  const chevron = el("span", { class: "cm-console-chevron", "aria-hidden": "true" }, icon("chevron-down", 14));
  chevron.style.display = "inline-flex";

  let toggle;
  if (collapsible) {
    toggle = el(
      "button",
      {
        class: "cm-btn cm-btn-ghost cm-btn-icon",
        type: "button",
        "aria-expanded": "false",
        "aria-controls": bodyId,
        "aria-label": "展开输出",
      },
      chevron,
    );
  } else {
    chevron.hidden = true;
    toggle = el("div", { class: "cm-row", style: { gap: "4px" } }, chevron);
  }

  const spin = spinner(13, "运行中");
  spin.hidden = true;

  const cancelBtn = button("取消", {
    variant: "danger-ghost",
    icon: "x",
    compact: true,
    ariaLabel: "取消当前运行",
    onClick: () => {
      if (running && typeof onCancel === "function") onCancel();
    },
  });
  cancelBtn.hidden = true;

  const clearBtn = button("清空", {
    variant: "ghost",
    icon: "eraser",
    compact: true,
    ariaLabel: "清空输出",
    onClick: () => {
      clear();
      if (typeof onClear === "function") onClear();
    },
  });

  const head = el(
    "div",
    { class: "cm-console-header" },
    toggle,
    titleEl,
    el("span", { class: "cm-row", style: { gap: "4px" } }, stateDot, stateText),
    el("span", { class: "cm-row", style: { gap: "4px", marginLeft: "auto" } }, spin, cancelBtn, clearBtn),
  );

  const body = el("div", {
    class: "cm-console-body",
    id: bodyId,
    role: "log",
    "aria-live": "polite",
    "aria-relevant": "additions",
    tabindex: "0",
  });
  body.style.overflowY = "auto";

  root.append(head, body);

  function nearBottom() {
    return body.scrollHeight - body.scrollTop - body.clientHeight < 32;
  }

  function showEmpty() {
    body.append(el("div", { class: "cm-console-empty cm-caption", style: { padding: "6px 0" } }, "尚无输出"));
  }

  function pushLine(node) {
    const empty = body.querySelector(".cm-console-empty");
    if (empty) empty.remove();
    const stick = autoFollow || nearBottom();
    body.append(node);
    while (body.childElementCount > MAX_CONSOLE_LINES) {
      if (body.firstElementChild) body.firstElementChild.remove();
      else break;
    }
    if (stick) {
      autoFollow = true;
      body.scrollTop = body.scrollHeight;
    }
  }

  function setOpen(open) {
    const next = collapsible ? Boolean(open) : true;
    root.dataset.open = next ? "true" : "false";
    body.hidden = !next;
    if (collapsible) {
      toggle.setAttribute("aria-expanded", next ? "true" : "false");
      toggle.classList.toggle("is-collapsed", !next);
      chevron.style.transform = next ? "" : "rotate(-90deg)";
    }
  }

  function start(nextTitle) {
    running = true;
    autoFollow = true;
    root.dataset.state = "running";
    if (nextTitle !== undefined && nextTitle !== null && String(nextTitle).trim() !== "") {
      titleEl.textContent = String(nextTitle);
    }
    body.replaceChildren();
    stateDot.className = "cm-dot cm-dot-pulse";
    stateDot.dataset.tone = "info";
    stateText.textContent = "运行中…";
    spin.hidden = false;
    cancelBtn.hidden = typeof onCancel !== "function";
    setOpen(true);
    return api;
  }

  function append(line, level = "info") {
    if (line === null || line === undefined) return;
    let payload = line;
    let levelName = typeof level === "string" && level.trim() !== "" ? level.trim().toLowerCase() : "info";

    // Log stream records ({ text, level, stream }) are accepted directly so
    // views do not have to pre-format every line.
    if (!isNode(payload) && typeof payload === "object") {
      const record = payload;
      payload = record.text !== undefined ? record.text : record.message !== undefined ? record.message : record.line !== undefined ? record.line : "";
      if (typeof record.level === "string" && record.level.trim() !== "") levelName = record.level.trim().toLowerCase();
      else if (record.stream === "stderr") levelName = "error";
    }

    if (isNode(payload)) {
      const lineNode = el("div", { class: "cm-console-line", dataset: { level: levelName } });
      lineNode.append(payload);
      pushLine(lineNode);
      return;
    }

    const parts = stripAnsi(payload).split(/\r?\n/);
    if (parts.length > 1 && parts[parts.length - 1] === "") parts.pop();
    for (const part of parts) {
      pushLine(
        el(
          "div",
          { class: "cm-console-line", dataset: { level: levelName } },
          part === "" ? " " : part,
        ),
      );
    }
  }

  function finish(ok, summary) {
    running = false;
    const success = Boolean(ok);
    root.dataset.state = success ? "success" : "danger";
    stateDot.className = "cm-dot";
    stateDot.dataset.tone = success ? "success" : "danger";
    stateText.textContent = success ? "已完成" : "失败";
    spin.hidden = true;
    cancelBtn.hidden = true;
    if (summary !== undefined && summary !== null && String(summary).trim() !== "") {
      pushLine(
        el(
          "div",
          { class: "cm-console-line cm-console-summary", dataset: { level: success ? "success" : "error" } },
          el("span", { class: "cm-row", style: { gap: "6px", alignItems: "center" } }, icon(success ? "check-circle" : "alert-circle", 14), el("span", null, textOf(summary))),
        ),
      );
    }
    return api;
  }

  function clear() {
    body.replaceChildren();
    if (!running) {
      root.dataset.state = "idle";
      stateDot.className = "cm-dot";
      stateDot.dataset.tone = "neutral";
      stateText.textContent = "空闲";
      spin.hidden = true;
      cancelBtn.hidden = true;
    }
    showEmpty();
  }

  if (collapsible) {
    toggle.addEventListener("click", () => setOpen(root.dataset.open !== "true"));
  }

  body.addEventListener(
    "scroll",
    () => {
      autoFollow = nearBottom();
    },
    { passive: true },
  );

  showEmpty();
  setOpen(collapsible ? false : true);

  const api = { root, start, append, finish, clear, setOpen, isOpen: () => root.dataset.open === "true" };
  return api;
}

