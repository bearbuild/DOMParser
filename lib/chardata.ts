// CharacterData and its interfaces. Offsets and lengths are UTF-16 code units, as the DOM
// requires, so the arithmetic happens on JavaScript strings and the result is stored whole.

import {
  CDATA,
  COMMENT,
  type DocState,
  ELEMENT,
  INTERNAL,
  N,
  PI,
  TEXT,
  atomStr,
  ctors,
  domError,
  indexOf,
  kId,
  kState,
  kindOf,
  nameOf,
  needArgs,
  nextOf,
  parentOf,
  prevOf,
  wrap,
} from "./internals.ts";
import { Node, charDataHooks, insertNode, nodesToNode, preInsert, removeNode, replaceChild } from "./node.ts";

/** Range upkeep for character-data edits. Set by range.ts. */
export const rangeHooks: {
  replaced: ((s: DocState, node: number, offset: number, count: number, added: number) => void) | null;
  split: ((s: DocState, node: number, offset: number, newNode: number, parent: number, index: number) => void) | null;
} = { replaced: null, split: null };

/** The document that constructors such as `new Text()` create nodes in. Set by document.ts. */
export const defaults: { state: () => DocState } = {
  state: () => {
    throw new Error("domparser: document.ts not loaded");
  },
};

/** "Replace data" of `node`. A `count` of -1 replaces through to the end. */
export function replaceData(node: Node, offset: number, count: number, data: string): void {
  const s = node[kState];
  const id = node[kId];
  if (offset === 0 && count === -1 && s.ranges === null) {
    N.setData(s.idx, id, data);
    s.version++;
    return;
  }
  const current = N.getData(s.idx, id);
  const length = current.length;
  if (offset > length) throw domError("IndexSizeError", "The offset is larger than the data's length.");
  if (count === -1 || offset + count > length) count = length - offset;
  N.setData(s.idx, id, current.slice(0, offset) + data + current.slice(offset + count));
  if (s.ranges !== null) rangeHooks.replaced?.(s, id, offset, count, data.length);
  s.version++;
}
charDataHooks.replace = replaceData;

const u32 = (v: unknown): number => Number(v) >>> 0;

export class CharacterData extends Node {
  get data(): string {
    return N.getData(this[kState].idx, this[kId]);
  }

  set data(value: string) {
    replaceData(this, 0, -1, value === null ? "" : `${value}`);
  }

  get length(): number {
    return N.getData(this[kState].idx, this[kId]).length;
  }

  substringData(offset: number, count: number): string {
    needArgs(arguments.length, 2, "CharacterData.substringData");
    const data = this.data;
    offset = u32(offset);
    count = u32(count);
    if (offset > data.length) throw domError("IndexSizeError", "The offset is larger than the data's length.");
    return data.slice(offset, offset + count);
  }

  appendData(data: string): void {
    needArgs(arguments.length, 1, "CharacterData.appendData");
    const s = this[kState];
    if (s.ranges === null) {
      N.appendData(s.idx, this[kId], `${data}`);
      s.version++;
    } else {
      replaceData(this, this.length, 0, `${data}`);
    }
  }

  insertData(offset: number, data: string): void {
    needArgs(arguments.length, 2, "CharacterData.insertData");
    replaceData(this, u32(offset), 0, `${data}`);
  }

  deleteData(offset: number, count: number): void {
    needArgs(arguments.length, 2, "CharacterData.deleteData");
    replaceData(this, u32(offset), u32(count), "");
  }

  replaceData(offset: number, count: number, data: string): void {
    needArgs(arguments.length, 3, "CharacterData.replaceData");
    replaceData(this, u32(offset), u32(count), `${data}`);
  }

  get previousElementSibling(): Node | null {
    return previousElementSibling(this);
  }

  get nextElementSibling(): Node | null {
    return nextElementSibling(this);
  }

  before(...nodes: (Node | string)[]): void {
    before(this, nodes);
  }

  after(...nodes: (Node | string)[]): void {
    after(this, nodes);
  }

  replaceWith(...nodes: (Node | string)[]): void {
    replaceWith(this, nodes);
  }

  remove(): void {
    removeNode(this);
  }
}

export class Text extends CharacterData {
  constructor(data: unknown = "", s?: DocState, id?: number) {
    if (data === INTERNAL) {
      super(INTERNAL, s, id);
    } else {
      const state = defaults.state();
      super(INTERNAL, state, N.createText(state.idx, TEXT, `${data as string}`));
      adopt(this);
    }
  }

  splitText(offset: number): Text {
    needArgs(arguments.length, 1, "Text.splitText");
    return splitText(this, u32(offset));
  }

  get wholeText(): string {
    const s = this[kState];
    let first = this[kId];
    const isText = (n: number) => kindOf(s, n) === TEXT || kindOf(s, n) === CDATA;
    for (let p = prevOf(s, first); p !== 0 && isText(p); p = prevOf(s, p)) first = p;
    let out = "";
    for (let n = first; n !== 0 && isText(n); n = nextOf(s, n)) out += N.getData(s.idx, n);
    return out;
  }
}

/** "Split a Text node" at `offset`. Returns the new node holding the rest of the data. */
export function splitText(node: Node, offset: number): Text {
  const s = node[kState];
  const id = node[kId];
  const data = N.getData(s.idx, id);
  if (offset > data.length) throw domError("IndexSizeError", "The offset is larger than the data's length.");
  const newNode = wrap(s, N.createText(s.idx, TEXT, data.slice(offset))) as Text;
  const parent = parentOf(s, id);
  if (parent !== 0) {
    insertNode(newNode, wrap(s, parent)!, nextOf(s, id));
    if (s.ranges !== null) rangeHooks.split?.(s, id, offset, newNode[kId], parent, indexOf(s, id));
  }
  replaceData(node, offset, data.length - offset, "");
  return newNode;
}

export class CDATASection extends Text {
  constructor(tok?: symbol, s?: DocState, id?: number) {
    if (tok !== INTERNAL) throw new TypeError("Illegal constructor");
    super(INTERNAL, s, id);
  }
}

export class Comment extends CharacterData {
  constructor(data: unknown = "", s?: DocState, id?: number) {
    if (data === INTERNAL) {
      super(INTERNAL, s, id);
    } else {
      const state = defaults.state();
      super(INTERNAL, state, N.createText(state.idx, COMMENT, `${data as string}`));
      adopt(this);
    }
  }
}

export class ProcessingInstruction extends CharacterData {
  get target(): string {
    return atomStr(nameOf(this[kState], this[kId]));
  }
}

/** Registers a wrapper the constructor built itself, so later lookups return the same object. */
import { setWrap } from "./internals.ts";
function adopt(node: Node): void {
  setWrap(node[kState], node[kId], node);
}
export { adopt as registerWrapper };

Object.defineProperty(CharacterData.prototype, Symbol.unscopables, {
  value: Object.assign(Object.create(null), { before: true, after: true, replaceWith: true, remove: true }),
  configurable: true,
});

ctors[TEXT] = Text as never;
ctors[CDATA] = CDATASection as never;
ctors[COMMENT] = Comment as never;
ctors[PI] = ProcessingInstruction as never;

for (const [C, tag] of [
  [CharacterData, "CharacterData"],
  [Text, "Text"],
  [CDATASection, "CDATASection"],
  [Comment, "Comment"],
  [ProcessingInstruction, "ProcessingInstruction"],
] as const) {
  Object.defineProperty(C.prototype, Symbol.toStringTag, { value: tag, configurable: true });
}

// ---- ChildNode and NonDocumentTypeChildNode, shared with Element and DocumentType ----

export function previousElementSibling(node: Node): Node | null {
  const s = node[kState];
  for (let p = prevOf(s, node[kId]); p !== 0; p = prevOf(s, p)) if (kindOf(s, p) === ELEMENT) return wrap(s, p);
  return null;
}

export function nextElementSibling(node: Node): Node | null {
  const s = node[kState];
  for (let n = nextOf(s, node[kId]); n !== 0; n = nextOf(s, n)) if (kindOf(s, n) === ELEMENT) return wrap(s, n);
  return null;
}

export function before(self: Node, nodes: unknown[]): void {
  const s = self[kState];
  const parent = parentOf(s, self[kId]);
  if (parent === 0) return;
  let viable = prevOf(s, self[kId]);
  while (viable !== 0 && nodes.includes(wrap(s, viable))) viable = prevOf(s, viable);
  const node = nodesToNode(s, nodes);
  // The previous sibling may have moved while converting; resolve the insertion point after.
  const reference = viable === 0 ? firstOf(s, parent) : nextOf(s, viable);
  preInsert(node, wrap(s, parent)!, wrap(s, reference));
}

export function after(self: Node, nodes: unknown[]): void {
  const s = self[kState];
  const parent = parentOf(s, self[kId]);
  if (parent === 0) return;
  let viable = nextOf(s, self[kId]);
  while (viable !== 0 && nodes.includes(wrap(s, viable))) viable = nextOf(s, viable);
  const node = nodesToNode(s, nodes);
  preInsert(node, wrap(s, parent)!, wrap(s, viable));
}

export function replaceWith(self: Node, nodes: unknown[]): void {
  const s = self[kState];
  const parent = parentOf(s, self[kId]);
  if (parent === 0) return;
  let viable = nextOf(s, self[kId]);
  while (viable !== 0 && nodes.includes(wrap(s, viable))) viable = nextOf(s, viable);
  const node = nodesToNode(s, nodes);
  const p = wrap(s, parent)!;
  if (self[kState] === s && parentOf(s, self[kId]) === parent) replaceChild(self, node, p);
  else preInsert(node, p, wrap(s, viable));
}

import { firstOf } from "./internals.ts";
