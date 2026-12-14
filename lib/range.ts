// AbstractRange, NodeRange, StaticRange and Range (https://dom.spec.whatwg.org/#ranges).
//
// A boundary point is a (wrapper, offset) pair. Wrappers rather than ids, because a node that
// moves to another document gets a new (DocState, id) but keeps its wrapper.
//
// Live ranges: a range's start and end always share a root, hence a DocState, and the range is
// enrolled (weakly) in that state's `ranges` set. Mutation code calls the hooks installed at
// the bottom of this file only when the set exists; the set is dropped again once its last
// range is collected, so a document without ranges pays one null check per mutation. When a
// detached subtree is adopted into another document, the ranges inside it are re-enrolled there.

import {
  ATTRIBUTE,
  CDATA,
  COMMENT,
  DOCTYPE,
  DOCUMENT,
  type DocState,
  ELEMENT,
  FRAGMENT,
  INTERNAL,
  N,
  NS_HTML,
  PI,
  TEXT,
  childCount,
  domError,
  firstOf,
  indexOf,
  kId,
  kState,
  kindOf,
  nameOf,
  needArgs,
  nextOf,
  nextPreorder,
  nextSkippingChildren,
  parentOf,
  qinfo,
  qnameId,
  rootOf,
  wrap,
} from "./internals.ts";
import { type Node, assertNode, charDataHooks, ensurePreInsertValidity, hooks, isAncestor, preInsert, removeNode, replaceAll } from "./node.ts";
import { rangeHooks, replaceData, splitText } from "./chardata.ts";
import { type DocumentFragment, factories, getDefaultDocument } from "./document.ts";
import { type Element, parseFragment } from "./element.ts";

const kSN = Symbol("startNode");
const kSO = Symbol("startOffset");
const kEN = Symbol("endNode");
const kEO = Symbol("endOffset");
const kCell = Symbol("enrollment");

const u32 = (v: unknown): number => Number(v) >>> 0;

// ---- tree helpers ----

function isCharData(n: Node): boolean {
  const k = kindOf(n[kState], n[kId]);
  return k === TEXT || k === CDATA || k === PI || k === COMMENT;
}

function isText(n: Node): boolean {
  const k = kindOf(n[kState], n[kId]);
  return k === TEXT || k === CDATA;
}

function isDoctype(n: Node): boolean {
  return kindOf(n[kState], n[kId]) === DOCTYPE;
}

function dataOf(n: Node): string {
  return N.getData(n[kState].idx, n[kId]);
}

function lengthOf(n: Node): number {
  const s = n[kState];
  switch (kindOf(s, n[kId])) {
    case DOCTYPE:
    case ATTRIBUTE:
      return 0;
    case TEXT:
    case CDATA:
    case PI:
    case COMMENT:
      return dataOf(n).length;
    default:
      return childCount(s, n[kId]);
  }
}

function sameRoot(a: Node, b: Node): boolean {
  const s = a[kState];
  return s === b[kState] && rootOf(s, a[kId]) === rootOf(s, b[kId]);
}

function parentNode(n: Node): Node | null {
  const s = n[kState];
  return wrap(s, parentOf(s, n[kId]));
}

/** The child of `parent` at `index`, or 0. */
function childAt(s: DocState, parent: number, index: number): number {
  let c = firstOf(s, parent);
  for (let i = 0; i < index && c !== 0; i++) c = nextOf(s, c);
  return c;
}

function chain(s: DocState, id: number): number[] {
  const out: number[] = [];
  for (let n = id; n !== 0; n = parentOf(s, n)) out.push(n);
  return out;
}

/** Position of boundary point (a, ao) relative to (b, bo): -1 before, 0 equal, 1 after. Same root. */
function position(a: Node, ao: number, b: Node, bo: number): number {
  if (a === b) return ao === bo ? 0 : ao < bo ? -1 : 1;
  const s = a[kState];
  const ca = chain(s, a[kId]);
  const cb = chain(s, b[kId]);
  let i = ca.length - 1;
  let j = cb.length - 1;
  while (i >= 0 && j >= 0 && ca[i] === cb[j]) {
    i--;
    j--;
  }
  if (i < 0) return indexOf(s, cb[j]!) < ao ? 1 : -1;
  if (j < 0) return indexOf(s, ca[i]!) < bo ? -1 : 1;
  for (let n = nextOf(s, ca[i]!); n !== 0; n = nextOf(s, n)) if (n === cb[j]) return -1;
  return 1;
}

/**
 * The nodes in tree order from `first` up to (not including) `stop` are exactly those after
 * the start point and before the end point. Of them, the ones that are not inclusive
 * ancestors of the end node are the nodes contained in the range.
 */
function span(sn: Node, so: number, en: Node, eo: number): { root: number; first: number; stop: number } {
  const s = sn[kState];
  const root = rootOf(s, sn[kId]);
  const first = childAt(s, sn[kId], so) || nextSkippingChildren(s, sn[kId], root);
  const stop = childAt(s, en[kId], eo) || nextSkippingChildren(s, en[kId], root);
  return { root, first, stop };
}

/** The contained nodes whose parent is not contained, in tree order. */
function containedTop(sn: Node, so: number, en: Node, eo: number): Node[] {
  const s = sn[kState];
  const { root, first, stop } = span(sn, so, en, eo);
  const endChain = new Set(chain(s, en[kId]));
  const out: Node[] = [];
  let n = first;
  while (n !== 0 && n !== stop) {
    if (endChain.has(n)) {
      n = nextPreorder(s, n, root);
    } else {
      out.push(wrap(s, n)!);
      n = nextSkippingChildren(s, n, root);
    }
  }
  return out;
}

/** Where a range collapses to once its contents are removed. Computed before the removal. */
function pointAfterRemoval(sn: Node, so: number, en: Node): [Node, number] {
  const s = sn[kState];
  const end = en[kId];
  if (sn === en || isAncestor(s, sn[kId], end)) return [sn, so];
  let reference = sn[kId];
  for (let p = parentOf(s, reference); p !== end && !isAncestor(s, p, end); p = parentOf(s, p)) reference = p;
  return [wrap(s, parentOf(s, reference))!, indexOf(s, reference) + 1];
}

function clone(n: Node, deep: boolean): Node {
  const s = n[kState];
  return wrap(s, N.cloneNode(s.idx, n[kId], s.idx, deep))!;
}

/** A clone of character data `node` holding `[from, to)` of its data, which `extract` also deletes. */
function slice(node: Node, from: number, to: number, extract: boolean): Node {
  const copy = clone(node, false);
  N.setData(copy[kState].idx, copy[kId], dataOf(node).slice(from, to));
  if (extract) replaceData(node, from, to - from, "");
  return copy;
}

/**
 * "Extract" or "clone the contents" of the range between two boundary points, into a new
 * fragment. Extracting collapses `range`, when given, once nothing can throw any more.
 */
function contents(sn: Node, so: number, en: Node, eo: number, extract: boolean, range?: Range): Node {
  const s = sn[kState];
  const fragment = wrap(s, N.createFragment(s.idx))!;
  if (sn === en && so === eo) return fragment;
  if (sn === en && isCharData(sn)) {
    preInsert(slice(sn, so, eo, extract), fragment, null);
    return fragment;
  }
  const sid = sn[kId];
  const eid = en[kId];
  let common = sid;
  while (common !== eid && !isAncestor(s, common, eid)) common = parentOf(s, common);
  // The first and last partially contained children of the common ancestor, or 0.
  let first = 0;
  if (common !== sid) for (first = sid; parentOf(s, first) !== common;) first = parentOf(s, first);
  let last = 0;
  if (common !== eid) for (last = eid; parentOf(s, last) !== common;) last = parentOf(s, last);
  const contained: Node[] = [];
  const stop = last !== 0 ? last : childAt(s, common, eo);
  for (let c = first !== 0 ? nextOf(s, first) : childAt(s, common, so); c !== 0 && c !== stop; c = nextOf(s, c)) {
    if (kindOf(s, c) === DOCTYPE) throw domError("HierarchyRequestError", "A doctype cannot be moved into a fragment.");
    contained.push(wrap(s, c)!);
  }
  if (range !== undefined) {
    const [node, offset] = pointAfterRemoval(sn, so, en);
    place(range, node, offset, node, offset);
  }
  if (first !== 0) {
    const child = wrap(s, first)!;
    if (isCharData(child)) {
      preInsert(slice(sn, so, lengthOf(sn), extract), fragment, null);
    } else {
      const copy = preInsert(clone(child, false), fragment, null);
      preInsert(contents(sn, so, child, lengthOf(child), extract), copy, null);
    }
  }
  for (const child of contained) preInsert(extract ? child : clone(child, true), fragment, null);
  if (last !== 0) {
    const child = wrap(s, last)!;
    if (isCharData(child)) {
      preInsert(slice(en, 0, eo, extract), fragment, null);
    } else {
      const copy = preInsert(clone(child, false), fragment, null);
      preInsert(contents(child, 0, en, eo, extract), copy, null);
    }
  }
  return fragment;
}

// ---- interfaces ----

export class AbstractRange {
  declare [kSN]: Node;
  declare [kSO]: number;
  declare [kEN]: Node;
  declare [kEO]: number;

  constructor(tok?: symbol) {
    if (tok !== INTERNAL) throw new TypeError("Illegal constructor");
  }

  get startOffset(): number {
    return this[kSO];
  }

  get endOffset(): number {
    return this[kEO];
  }

  get collapsed(): boolean {
    return this[kSN] === this[kEN] && this[kSO] === this[kEO];
  }
}

/** A range whose boundary points are exposed as nodes: the base of StaticRange and Range. */
export class NodeRange extends AbstractRange {
  get startContainer(): Node {
    return this[kSN];
  }

  get endContainer(): Node {
    return this[kEN];
  }
}

export interface StaticRangeInit {
  startContainer: Node;
  startOffset: number;
  endContainer: Node;
  endOffset: number;
}

export class StaticRange extends NodeRange {
  constructor(init: StaticRangeInit) {
    needArgs(arguments.length, 1, "StaticRange constructor");
    if (init === null || (typeof init !== "object" && typeof init !== "function"))
      throw new TypeError("StaticRange constructor: the argument is not an object.");
    // Dictionary members convert in lexicographical order.
    const { endContainer, endOffset, startContainer, startOffset } = init;
    for (const [name, value] of Object.entries({ endContainer, endOffset, startContainer, startOffset })) {
      if (value === undefined) throw new TypeError(`StaticRange constructor: ${name} is required.`);
    }
    assertNode(endContainer);
    const eo = u32(endOffset);
    assertNode(startContainer);
    const so = u32(startOffset);
    for (const node of [startContainer, endContainer]) {
      const kind = kindOf(node[kState], node[kId]);
      if (kind === DOCTYPE || kind === ATTRIBUTE) throw domError("InvalidNodeTypeError", "A StaticRange boundary cannot be a doctype or an attribute.");
    }
    super(INTERNAL);
    this[kSN] = startContainer;
    this[kSO] = so;
    this[kEN] = endContainer;
    this[kEO] = eo;
  }
}

/** A range's membership of one document's live ranges. */
interface Cell {
  ref: WeakRef<Range>;
  s: DocState;
}

function unenroll(cell: Cell): void {
  const set = cell.s.ranges;
  if (set === null) return;
  set.delete(cell.ref);
  if (set.size === 0) cell.s.ranges = null;
}

const collected = new FinalizationRegistry<Cell>(unenroll);

/** Sets both boundary points, moving the range to the live ranges of the document they are in. */
function place(r: Range, sn: Node, so: number, en: Node, eo: number): void {
  r[kSN] = sn;
  r[kSO] = so;
  r[kEN] = en;
  r[kEO] = eo;
  const cell = r[kCell];
  const s = sn[kState];
  if (cell.s === s) return;
  unenroll(cell);
  cell.s = s;
  (s.ranges ??= new Set()).add(cell.ref);
}

/** "Set the start or end" of a range. */
function setBoundary(r: Range, node: Node, offset: number, start: boolean): void {
  if (isDoctype(node)) throw domError("InvalidNodeTypeError", "A range boundary cannot be a doctype.");
  if (offset > lengthOf(node)) throw domError("IndexSizeError", "The offset is larger than the node's length.");
  if (start) {
    if (!sameRoot(r[kSN], node) || position(node, offset, r[kEN], r[kEO]) > 0) place(r, node, offset, node, offset);
    else place(r, node, offset, r[kEN], r[kEO]);
  } else {
    if (!sameRoot(r[kSN], node) || position(node, offset, r[kSN], r[kSO]) < 0) place(r, node, offset, node, offset);
    else place(r, r[kSN], r[kSO], node, offset);
  }
}

function parentOrThrow(node: Node): Node {
  const parent = parentNode(node);
  if (parent === null) throw domError("InvalidNodeTypeError", "The node has no parent.");
  return parent;
}

function assertRange(x: unknown): asserts x is Range {
  if (typeof x !== "object" || x === null || !(kCell in x)) throw new TypeError("Argument is not a Range.");
}

/** Validates a (node, offset) point for isPointInRange and comparePoint. */
function checkPoint(node: Node, offset: number): void {
  if (isDoctype(node)) throw domError("InvalidNodeTypeError", "A doctype cannot hold a boundary point.");
  if (offset > lengthOf(node)) throw domError("IndexSizeError", "The offset is larger than the node's length.");
}

export class Range extends NodeRange {
  static readonly START_TO_START = 0;
  static readonly START_TO_END = 1;
  static readonly END_TO_END = 2;
  static readonly END_TO_START = 3;
  declare readonly START_TO_START: number;
  declare readonly START_TO_END: number;
  declare readonly END_TO_END: number;
  declare readonly END_TO_START: number;

  declare [kCell]: Cell;

  constructor(tok?: symbol, container?: Node) {
    super(INTERNAL);
    const node: Node = tok === INTERNAL && container !== undefined ? container : getDefaultDocument();
    const s = node[kState];
    const cell = { ref: new WeakRef(this), s };
    this[kCell] = cell;
    (s.ranges ??= new Set()).add(cell.ref);
    collected.register(this, cell);
    place(this, node, 0, node, 0);
  }

  get commonAncestorContainer(): Node {
    const s = this[kSN][kState];
    const end = this[kEN][kId];
    let common = this[kSN][kId];
    while (common !== end && !isAncestor(s, common, end)) common = parentOf(s, common);
    return wrap(s, common)!;
  }

  setStart(node: Node, offset: number): void {
    needArgs(arguments.length, 2, "Range.setStart");
    assertNode(node);
    setBoundary(this, node, u32(offset), true);
  }

  setEnd(node: Node, offset: number): void {
    needArgs(arguments.length, 2, "Range.setEnd");
    assertNode(node);
    setBoundary(this, node, u32(offset), false);
  }

  setStartBefore(node: Node): void {
    needArgs(arguments.length, 1, "Range.setStartBefore");
    assertNode(node);
    setBoundary(this, parentOrThrow(node), indexOf(node[kState], node[kId]), true);
  }

  setStartAfter(node: Node): void {
    needArgs(arguments.length, 1, "Range.setStartAfter");
    assertNode(node);
    setBoundary(this, parentOrThrow(node), indexOf(node[kState], node[kId]) + 1, true);
  }

  setEndBefore(node: Node): void {
    needArgs(arguments.length, 1, "Range.setEndBefore");
    assertNode(node);
    setBoundary(this, parentOrThrow(node), indexOf(node[kState], node[kId]), false);
  }

  setEndAfter(node: Node): void {
    needArgs(arguments.length, 1, "Range.setEndAfter");
    assertNode(node);
    setBoundary(this, parentOrThrow(node), indexOf(node[kState], node[kId]) + 1, false);
  }

  collapse(toStart = false): void {
    if (toStart) place(this, this[kSN], this[kSO], this[kSN], this[kSO]);
    else place(this, this[kEN], this[kEO], this[kEN], this[kEO]);
  }

  selectNode(node: Node): void {
    needArgs(arguments.length, 1, "Range.selectNode");
    assertNode(node);
    const parent = parentOrThrow(node);
    const index = indexOf(node[kState], node[kId]);
    place(this, parent, index, parent, index + 1);
  }

  selectNodeContents(node: Node): void {
    needArgs(arguments.length, 1, "Range.selectNodeContents");
    assertNode(node);
    if (isDoctype(node)) throw domError("InvalidNodeTypeError", "A doctype has no contents to select.");
    place(this, node, 0, node, lengthOf(node));
  }

  compareBoundaryPoints(how: number, sourceRange: Range): number {
    needArgs(arguments.length, 2, "Range.compareBoundaryPoints");
    how = Number(how) & 0xffff;
    assertRange(sourceRange);
    if (how > 3) throw domError("NotSupportedError", "Unknown boundary point comparison.");
    if (!sameRoot(this[kSN], sourceRange[kSN])) throw domError("WrongDocumentError", "The ranges are in different trees.");
    const mine = how === Range.START_TO_START || how === Range.END_TO_START;
    const theirs = how === Range.START_TO_START || how === Range.START_TO_END;
    return position(
      mine ? this[kSN] : this[kEN],
      mine ? this[kSO] : this[kEO],
      theirs ? sourceRange[kSN] : sourceRange[kEN],
      theirs ? sourceRange[kSO] : sourceRange[kEO],
    );
  }

  deleteContents(): void {
    if (this.collapsed) return;
    const sn = this[kSN];
    const so = this[kSO];
    const en = this[kEN];
    const eo = this[kEO];
    if (sn === en && isCharData(sn)) {
      replaceData(sn, so, eo - so, "");
      return;
    }
    const remove = containedTop(sn, so, en, eo);
    const [node, offset] = pointAfterRemoval(sn, so, en);
    place(this, node, offset, node, offset);
    if (isCharData(sn)) replaceData(sn, so, lengthOf(sn) - so, "");
    for (const n of remove) removeNode(n);
    if (isCharData(en)) replaceData(en, 0, eo, "");
  }

  extractContents(): DocumentFragment {
    return contents(this[kSN], this[kSO], this[kEN], this[kEO], true, this) as DocumentFragment;
  }

  cloneContents(): DocumentFragment {
    return contents(this[kSN], this[kSO], this[kEN], this[kEO], false) as DocumentFragment;
  }

  insertNode(node: Node): void {
    needArgs(arguments.length, 1, "Range.insertNode");
    assertNode(node);
    const sn = this[kSN];
    const s = sn[kState];
    const kind = kindOf(s, sn[kId]);
    const text = kind === TEXT || kind === CDATA;
    if (kind === PI || kind === COMMENT || (text && parentOf(s, sn[kId]) === 0) || sn === node) {
      throw domError("HierarchyRequestError", "A node cannot be inserted at the range's start.");
    }
    let reference = text ? sn : wrap(s, childAt(s, sn[kId], this[kSO]));
    const parent = reference === null ? sn : parentNode(reference)!;
    ensurePreInsertValidity(node, parent, reference);
    if (text) reference = splitText(sn, this[kSO]);
    if (node === reference) reference = wrap(s, nextOf(s, node[kId]));
    removeNode(node);
    let offset = reference === null ? lengthOf(parent) : indexOf(s, reference[kId]);
    offset += kindOf(node[kState], node[kId]) === FRAGMENT ? lengthOf(node) : 1;
    preInsert(node, parent, reference);
    if (this.collapsed) place(this, this[kSN], this[kSO], parent, offset);
  }

  surroundContents(newParent: Node): void {
    needArgs(arguments.length, 1, "Range.surroundContents");
    assertNode(newParent);
    // A non-Text node is partially contained exactly when the boundaries sit under different nodes.
    const holder = (n: Node): Node | null => (isText(n) ? parentNode(n) : n);
    if (holder(this[kSN]) !== holder(this[kEN])) throw domError("InvalidStateError", "The range partially contains a node that is not text.");
    const kind = kindOf(newParent[kState], newParent[kId]);
    if (kind === DOCUMENT || kind === DOCTYPE || kind === FRAGMENT) throw domError("InvalidNodeTypeError", "This node cannot surround a range's contents.");
    const fragment = this.extractContents();
    if (firstOf(newParent[kState], newParent[kId]) !== 0) replaceAll(null, newParent);
    this.insertNode(newParent);
    preInsert(fragment, newParent, null);
    this.selectNode(newParent);
  }

  cloneRange(): Range {
    const range = new Range(INTERNAL, this[kSN]);
    place(range, this[kSN], this[kSO], this[kEN], this[kEO]);
    return range;
  }

  detach(): void {}

  isPointInRange(node: Node, offset: number): boolean {
    needArgs(arguments.length, 2, "Range.isPointInRange");
    assertNode(node);
    offset = u32(offset);
    if (!sameRoot(node, this[kSN])) return false;
    checkPoint(node, offset);
    return position(node, offset, this[kSN], this[kSO]) >= 0 && position(node, offset, this[kEN], this[kEO]) <= 0;
  }

  comparePoint(node: Node, offset: number): number {
    needArgs(arguments.length, 2, "Range.comparePoint");
    assertNode(node);
    offset = u32(offset);
    if (!sameRoot(node, this[kSN])) throw domError("WrongDocumentError", "The node is in a different tree.");
    checkPoint(node, offset);
    if (position(node, offset, this[kSN], this[kSO]) < 0) return -1;
    return position(node, offset, this[kEN], this[kEO]) > 0 ? 1 : 0;
  }

  intersectsNode(node: Node): boolean {
    needArgs(arguments.length, 1, "Range.intersectsNode");
    assertNode(node);
    if (!sameRoot(node, this[kSN])) return false;
    const parent = parentNode(node);
    if (parent === null) return true;
    const offset = indexOf(node[kState], node[kId]);
    return position(parent, offset, this[kEN], this[kEO]) < 0 && position(parent, offset + 1, this[kSN], this[kSO]) > 0;
  }

  toString(): string {
    const sn = this[kSN];
    const en = this[kEN];
    if (sn === en && isText(sn)) return dataOf(sn).slice(this[kSO], this[kEO]);
    const s = sn[kState];
    let out = isText(sn) ? dataOf(sn).slice(this[kSO]) : "";
    const { root, first, stop } = span(sn, this[kSO], en, this[kEO]);
    for (let n = first; n !== 0 && n !== stop; n = nextPreorder(s, n, root)) {
      const kind = kindOf(s, n);
      if ((kind === TEXT || kind === CDATA) && n !== en[kId]) out += N.getData(s.idx, n);
    }
    if (isText(en)) out += dataOf(en).slice(0, this[kEO]);
    return out;
  }

  /** https://html.spec.whatwg.org/multipage/dynamic-markup-insertion.html#dom-range-createcontextualfragment */
  createContextualFragment(markup: string): DocumentFragment {
    needArgs(arguments.length, 1, "Range.createContextualFragment");
    markup = `${markup}`;
    const node = this[kSN];
    const s = node[kState];
    const kind = kindOf(s, node[kId]);
    let context = 0;
    if (kind === ELEMENT) context = node[kId];
    else if (kind === TEXT || kind === CDATA || kind === COMMENT) context = parentOf(s, node[kId]);
    if (context !== 0 && kindOf(s, context) !== ELEMENT) context = 0;
    if (context !== 0 && s.isHtml) {
      const q = qinfo(nameOf(s, context));
      if (q.ns === NS_HTML && q.local === "html") context = 0;
    }
    if (context === 0) context = N.createElement(s.idx, qnameId(NS_HTML, null, "body"));
    return parseFragment(wrap(s, context) as Element, markup) as DocumentFragment;
  }
}

for (const [name, value] of Object.entries({ START_TO_START: 0, START_TO_END: 1, END_TO_END: 2, END_TO_START: 3 })) {
  Object.defineProperty(Range, name, { value, enumerable: true, writable: false, configurable: false });
  Object.defineProperty(Range.prototype, name, { value, enumerable: true, writable: false, configurable: false });
}

for (const [C, tag] of [
  [AbstractRange, "AbstractRange"],
  [NodeRange, "NodeRange"],
  [StaticRange, "StaticRange"],
  [Range, "Range"],
] as const) {
  Object.defineProperty(C.prototype, Symbol.toStringTag, { value: tag, configurable: true });
}

factories.createRange = (doc) => new Range(INTERNAL, doc);

// ---- live range upkeep ----

/** Calls `fn` for each live range of `s`, dropping the ones that have been collected. */
function eachRange(s: DocState, fn: (r: Range) => void): void {
  const set = s.ranges;
  if (set === null) return;
  for (const ref of set) {
    const r = ref.deref();
    if (r === undefined) set.delete(ref);
    else fn(r);
  }
  if (set.size === 0) s.ranges = null;
}

function isInclusiveDescendant(s: DocState, id: number, ancestor: number): boolean {
  for (let n = id; n !== 0; n = parentOf(s, n)) if (n === ancestor) return true;
  return false;
}

// "Insert", step 5: `count` nodes are about to go into `parent` before its child at `index`.
hooks.inserting = (s, parent, index, count) => {
  eachRange(s, (r) => {
    if (r[kSN][kId] === parent && r[kSO] > index) r[kSO] += count;
    if (r[kEN][kId] === parent && r[kEO] > index) r[kEO] += count;
  });
};

// "Remove", steps 4 to 7: `node`, the child of `parent` at `index`, is about to be removed.
hooks.removing = (s, node, parent, index) => {
  let p: Node | null = null;
  eachRange(s, (r) => {
    if (isInclusiveDescendant(s, r[kSN][kId], node)) {
      r[kSN] = p ??= wrap(s, parent)!;
      r[kSO] = index;
    } else if (r[kSN][kId] === parent && r[kSO] > index) r[kSO]--;
    if (isInclusiveDescendant(s, r[kEN][kId], node)) {
      r[kEN] = p ??= wrap(s, parent)!;
      r[kEO] = index;
    } else if (r[kEN][kId] === parent && r[kEO] > index) r[kEO]--;
  });
};

// A detached subtree left `src` for another document, taking the ranges inside it along.
hooks.adopted = (src) => {
  eachRange(src, (r) => {
    if (r[kSN][kState] !== src) place(r, r[kSN], r[kSO], r[kEN], r[kEO]);
  });
};

// "Replace data", steps 8 to 11.
rangeHooks.replaced = (s, node, offset, count, added) => {
  const adjust = (o: number): number => (o <= offset ? o : o <= offset + count ? offset : o + added - count);
  eachRange(s, (r) => {
    if (r[kSN][kId] === node) r[kSO] = adjust(r[kSO]);
    if (r[kEN][kId] === node) r[kEO] = adjust(r[kEO]);
  });
};

// "Split a Text node", steps 7.2 to 7.5: `newNode` now follows `node`, which is at `index`.
rangeHooks.split = (s, node, offset, newNode, parent, index) => {
  let w: Node | null = null;
  eachRange(s, (r) => {
    if (r[kSN][kId] === node && r[kSO] > offset) {
      r[kSN] = w ??= wrap(s, newNode)!;
      r[kSO] -= offset;
    } else if (r[kSN][kId] === parent && r[kSO] === index + 1) r[kSO]++;
    if (r[kEN][kId] === node && r[kEO] > offset) {
      r[kEN] = w ??= wrap(s, newNode)!;
      r[kEO] -= offset;
    } else if (r[kEN][kId] === parent && r[kEO] === index + 1) r[kEO]++;
  });
};

// normalize(), step 6: text node `from` is about to be merged into `into`, after its first `length` units.
charDataHooks.merged = (s, into, from, length) => {
  const parent = parentOf(s, from);
  const index = indexOf(s, from);
  const target = wrap(s, into)!;
  eachRange(s, (r) => {
    if (r[kSN][kId] === from) {
      r[kSN] = target;
      r[kSO] += length;
    } else if (r[kSN][kId] === parent && r[kSO] === index) {
      r[kSN] = target;
      r[kSO] = length;
    }
    if (r[kEN][kId] === from) {
      r[kEN] = target;
      r[kEO] += length;
    } else if (r[kEN][kId] === parent && r[kEO] === index) {
      r[kEN] = target;
      r[kEO] = length;
    }
  });
};
