// Shared plumbing between the DOM classes: the native binding, per-document state, direct
// reads of the node records in native memory, and the wrapper cache.
//
// A node is addressed by (DocState, id). Wrappers hold both under symbols. Tree structure is
// read straight out of the native chunks (no native call); everything else goes through `N`.

import native from "../native/binding.cjs";
import type { Node } from "./node.ts";
import type { Range } from "./range.ts";

export const N = native;

export const kState = Symbol("domparser.state");
export const kId = Symbol("domparser.id");
/** Passed as the first constructor argument when the library itself builds a wrapper. */
export const INTERNAL = Symbol("domparser.internal");

export const ELEMENT = 1;
export const ATTRIBUTE = 2;
export const TEXT = 3;
export const CDATA = 4;
export const PI = 7;
export const COMMENT = 8;
export const DOCUMENT = 9;
export const DOCTYPE = 10;
export const FRAGMENT = 11;

export const DOC_NODE = 1;

export const NS_HTML = "http://www.w3.org/1999/xhtml";
export const NS_XML = "http://www.w3.org/XML/1998/namespace";
export const NS_XMLNS = "http://www.w3.org/2000/xmlns/";
export const NS_SVG = "http://www.w3.org/2000/svg";
export const NS_MATHML = "http://www.w3.org/1998/Math/MathML";

const registry = new FinalizationRegistry<[idx: number, generation: number]>(([idx, generation]) => N.freeDocument(idx, generation));

export class DocState {
  readonly idx: number;
  chunks: Uint32Array[] = [];
  wraps: (Array<Node | undefined> | undefined)[] = [];
  /** Bumped on every mutation of this document's nodes; live collections cache against it. */
  version = 0;
  isHtml: boolean;
  contentType: string;
  url = "about:blank";
  /** Live ranges and node iterators to keep in step with mutations. Null while there are none. */
  ranges: Set<WeakRef<Range>> | null = null;
  iterators: Set<WeakRef<object>> | null = null;

  constructor(idx: number, isHtml: boolean, contentType: string) {
    this.idx = idx;
    this.isHtml = isHtml;
    this.contentType = contentType;
    // The native side holds this object weakly and frees the document once it is collected,
    // from the finalizer or, inside a synchronous loop, when a later document is created.
    registry.register(this, [idx, N.bindOwner(idx, this)]);
  }
}

function loadChunk(s: DocState, k: number): Uint32Array {
  const c = N.chunk(s.idx, k);
  if (c === null) throw new Error("domparser: node id out of range");
  s.chunks[k] = c;
  return c;
}

/** Field `f` of node `id`. Chunk `k` holds 256 << k records of 8 fields each. */
function rd(s: DocState, id: number, f: number): number {
  const k = 31 - Math.clz32((id >>> 8) + 1);
  let c = s.chunks[k];
  if (c === undefined) c = loadChunk(s, k);
  return c[((id - (((1 << k) - 1) << 8)) << 3) + f]!;
}

export const kindOf = (s: DocState, id: number): number => rd(s, id, 0);
export const parentOf = (s: DocState, id: number): number => rd(s, id, 1);
export const firstOf = (s: DocState, id: number): number => rd(s, id, 2);
export const lastOf = (s: DocState, id: number): number => rd(s, id, 3);
export const prevOf = (s: DocState, id: number): number => rd(s, id, 4);
export const nextOf = (s: DocState, id: number): number => rd(s, id, 5);
export const nameOf = (s: DocState, id: number): number => rd(s, id, 6);
export const extraOf = (s: DocState, id: number): number => rd(s, id, 7);

/** The node after `id` in a preorder walk of `root`'s subtree, or 0. */
export function nextPreorder(s: DocState, id: number, root: number): number {
  const c = firstOf(s, id);
  if (c !== 0) return c;
  return nextSkippingChildren(s, id, root);
}

export function nextSkippingChildren(s: DocState, id: number, root: number): number {
  for (;;) {
    if (id === root) return 0;
    const n = nextOf(s, id);
    if (n !== 0) return n;
    id = parentOf(s, id);
    if (id === 0) return 0;
  }
}

export function rootOf(s: DocState, id: number): number {
  for (;;) {
    const p = parentOf(s, id);
    if (p === 0) return id;
    id = p;
  }
}

export function indexOf(s: DocState, id: number): number {
  let i = 0;
  for (let p = prevOf(s, id); p !== 0; p = prevOf(s, p)) i++;
  return i;
}

export function childCount(s: DocState, id: number): number {
  let i = 0;
  for (let c = firstOf(s, id); c !== 0; c = nextOf(s, c)) i++;
  return i;
}

// ---- wrappers ----

type Ctor = new (tok: symbol, s: DocState, id: number) => Node;
/** Wrapper constructors by node type, filled in by the modules that define the classes. */
export const ctors: Record<number, Ctor> = {};
/** Picks the element interface for a qualified name. Set by element.ts. */
export const elementCtor: { pick: (info: QInfo) => Ctor } = { pick: () => ctors[ELEMENT]! };

function slot(s: DocState, id: number): [Array<Node | undefined>, number] {
  const k = 31 - Math.clz32((id >>> 8) + 1);
  let ws = s.wraps[k];
  if (ws === undefined) ws = s.wraps[k] = new Array<Node | undefined>(256 << k).fill(undefined);
  return [ws, id - (((1 << k) - 1) << 8)];
}

export function wrap(s: DocState, id: number): Node | null {
  if (id === 0) return null;
  const k = 31 - Math.clz32((id >>> 8) + 1);
  const off = id - (((1 << k) - 1) << 8);
  let ws = s.wraps[k];
  if (ws === undefined) ws = s.wraps[k] = new Array<Node | undefined>(256 << k).fill(undefined);
  let w = ws[off];
  if (w === undefined) {
    const kind = kindOf(s, id);
    const C = kind === ELEMENT ? qinfo(nameOf(s, id)).ctor : ctors[kind];
    if (C === undefined) throw new Error(`domparser: no wrapper for node type ${kind}`);
    w = new C(INTERNAL, s, id);
    ws[off] = w;
  }
  return w;
}

/** The existing wrapper for `id`, if any. */
export function peekWrap(s: DocState, id: number): Node | undefined {
  const [ws, off] = slot(s, id);
  return ws[off];
}

export function setWrap(s: DocState, id: number, w: Node | undefined): void {
  const [ws, off] = slot(s, id);
  ws[off] = w;
}

// ---- names ----

export interface QInfo {
  id: number;
  ns: string | null;
  prefix: string | null;
  local: string;
  qualified: string;
  /** ASCII-uppercased qualified name, for `tagName` of HTML elements in HTML documents. */
  upper: string;
  ctor: Ctor;
}

const qinfos: (QInfo | undefined)[] = [];
const qids = new Map<string, number>();

export function asciiUpper(s: string): string {
  return s.replace(/[a-z]+/g, (m) => m.toUpperCase());
}

export function asciiLower(s: string): string {
  return /[A-Z]/.test(s) ? s.replace(/[A-Z]+/g, (m) => m.toLowerCase()) : s;
}

export function qinfo(q: number): QInfo {
  let info = qinfos[q];
  if (info === undefined) {
    const [ns, prefix, local, qualified] = N.qnameParts(q) as [string, string, string, string];
    info = {
      id: q,
      ns: ns === "" ? null : ns,
      prefix: prefix === "" ? null : prefix,
      local,
      qualified,
      upper: asciiUpper(qualified),
      ctor: undefined as unknown as Ctor,
    };
    info.ctor = elementCtor.pick(info);
    qinfos[q] = info;
  }
  return info;
}

export function qnameId(ns: string | null, prefix: string | null, local: string): number {
  const key = `${ns ?? ""}\u0000${prefix ?? ""}\u0000${local}`;
  let q = qids.get(key);
  if (q === undefined) {
    q = N.qname(ns ?? "", prefix ?? "", local);
    qids.set(key, q);
  }
  return q;
}

const atoms = new Map<string, number>();

export function atomOf(s: string): number {
  let a = atoms.get(s);
  if (a === undefined) {
    a = N.intern(s);
    atoms.set(s, a);
  }
  return a;
}

const atomStrings: (string | undefined)[] = [""];

export function atomStr(a: number): string {
  let s = atomStrings[a];
  if (s === undefined) s = atomStrings[a] = N.atomString(a);
  return s;
}

// ---- errors ----

export function domError(name: string, message: string): DOMException {
  return new DOMException(message, name);
}

export function needArgs(given: number, required: number, what: string): void {
  if (given < required) throw new TypeError(`${what}: ${required} argument${required === 1 ? "" : "s"} required, but only ${given} present.`);
}
