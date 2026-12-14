// Node, NodeList, and the DOM Standard's mutation algorithms (https://dom.spec.whatwg.org/#mutation-algorithms).
// Validation reads tree structure from native memory, so a rejected call costs no native call
// and an accepted one costs exactly one.

import {
  ATTRIBUTE,
  CDATA,
  COMMENT,
  DOCTYPE,
  DOCUMENT,
  DOC_NODE,
  type DocState,
  ELEMENT,
  FRAGMENT,
  INTERNAL,
  N,
  PI,
  TEXT,
  atomOf,
  atomStr,
  childCount,
  domError,
  extraOf,
  firstOf,
  indexOf,
  kId,
  kState,
  kindOf,
  lastOf,
  nameOf,
  needArgs,
  nextOf,
  nextPreorder,
  nextSkippingChildren,
  parentOf,
  peekWrap,
  prevOf,
  qinfo,
  rootOf,
  setWrap,
  wrap,
} from "./internals.ts";
import { EventTarget } from "./events.ts";

const kChildNodes = Symbol("childNodes");
const HREF = atomOf("href");

/** Callbacks that keep live ranges and node iterators in step with mutations. Set by range.ts and traversal.ts. */
export const hooks: {
  /** `count` nodes are about to be inserted into `parent` before its child at `index`. */
  inserting: ((s: DocState, parent: number, index: number, count: number) => void) | null;
  /** `node`, the child of `parent` at `index`, is about to be removed. */
  removing: ((s: DocState, node: number, parent: number, index: number) => void) | null;
  /** A detached subtree has just left `src` for another document. */
  adopted: ((src: DocState) => void) | null;
  iteratorRemoving: ((s: DocState, node: number) => void) | null;
} = { inserting: null, removing: null, adopted: null, iteratorRemoving: null };

export class Node extends EventTarget {
  static readonly ELEMENT_NODE = 1;
  static readonly ATTRIBUTE_NODE = 2;
  static readonly TEXT_NODE = 3;
  static readonly CDATA_SECTION_NODE = 4;
  static readonly ENTITY_REFERENCE_NODE = 5;
  static readonly ENTITY_NODE = 6;
  static readonly PROCESSING_INSTRUCTION_NODE = 7;
  static readonly COMMENT_NODE = 8;
  static readonly DOCUMENT_NODE = 9;
  static readonly DOCUMENT_TYPE_NODE = 10;
  static readonly DOCUMENT_FRAGMENT_NODE = 11;
  static readonly NOTATION_NODE = 12;
  static readonly DOCUMENT_POSITION_DISCONNECTED = 0x01;
  static readonly DOCUMENT_POSITION_PRECEDING = 0x02;
  static readonly DOCUMENT_POSITION_FOLLOWING = 0x04;
  static readonly DOCUMENT_POSITION_CONTAINS = 0x08;
  static readonly DOCUMENT_POSITION_CONTAINED_BY = 0x10;
  static readonly DOCUMENT_POSITION_IMPLEMENTATION_SPECIFIC = 0x20;

  declare [kState]: DocState;
  declare [kId]: number;
  declare [kChildNodes]?: NodeList;

  constructor(tok?: symbol, s?: DocState, id?: number) {
    super();
    if (tok !== INTERNAL) throw new TypeError("Illegal constructor");
    this[kState] = s!;
    this[kId] = id!;
  }

  get nodeType(): number {
    return kindOf(this[kState], this[kId]);
  }

  get nodeName(): string {
    const s = this[kState];
    const id = this[kId];
    switch (kindOf(s, id)) {
      case ELEMENT: {
        const q = qinfo(nameOf(s, id));
        return s.isHtml && q.ns === "http://www.w3.org/1999/xhtml" ? q.upper : q.qualified;
      }
      case ATTRIBUTE:
        return qinfo(nameOf(s, id)).qualified;
      case TEXT:
        return "#text";
      case CDATA:
        return "#cdata-section";
      case PI:
      case DOCTYPE:
        return atomStr(nameOf(s, id));
      case COMMENT:
        return "#comment";
      case DOCUMENT:
        return "#document";
      default:
        return "#document-fragment";
    }
  }

  get baseURI(): string {
    const s = this[kState];
    // The document base URL: the first <base href> in an HTML document, else the document's URL.
    if (s.isHtml) {
      const base = N.querySelector(s.idx, DOC_NODE, "base[href]");
      if (base > 0) {
        try {
          return new URL(N.getAttr(s.idx, base, HREF) ?? "", s.url).href;
        } catch {}
      }
    }
    return s.url;
  }

  get isConnected(): boolean {
    return rootOf(this[kState], this[kId]) === DOC_NODE;
  }

  get ownerDocument(): Node | null {
    return this[kId] === DOC_NODE ? null : wrap(this[kState], DOC_NODE);
  }

  getRootNode(_options?: unknown): Node {
    const s = this[kState];
    return wrap(s, rootOf(s, this[kId]))!;
  }

  get parentNode(): Node | null {
    const s = this[kState];
    return wrap(s, parentOf(s, this[kId]));
  }

  get parentElement(): Node | null {
    const s = this[kState];
    const p = parentOf(s, this[kId]);
    return p !== 0 && kindOf(s, p) === ELEMENT ? wrap(s, p) : null;
  }

  hasChildNodes(): boolean {
    return firstOf(this[kState], this[kId]) !== 0;
  }

  get childNodes(): NodeList {
    return (this[kChildNodes] ??= liveProxy(
      new NodeList(INTERNAL, this[kState], () => {
        const s = this[kState];
        const ids: number[] = [];
        for (let c = firstOf(s, this[kId]); c !== 0; c = nextOf(s, c)) ids.push(c);
        return [s, ids];
      }),
    ));
  }

  get firstChild(): Node | null {
    const s = this[kState];
    return wrap(s, firstOf(s, this[kId]));
  }

  get lastChild(): Node | null {
    const s = this[kState];
    return wrap(s, lastOf(s, this[kId]));
  }

  get previousSibling(): Node | null {
    const s = this[kState];
    return wrap(s, prevOf(s, this[kId]));
  }

  get nextSibling(): Node | null {
    const s = this[kState];
    return wrap(s, nextOf(s, this[kId]));
  }

  get nodeValue(): string | null {
    const s = this[kState];
    const id = this[kId];
    switch (kindOf(s, id)) {
      case ATTRIBUTE:
        return N.attrNodeValue(s.idx, id);
      case TEXT:
      case CDATA:
      case PI:
      case COMMENT:
        return N.getData(s.idx, id);
      default:
        return null;
    }
  }

  set nodeValue(value: string | null) {
    setStringValue(this, value);
  }

  get textContent(): string | null {
    const s = this[kState];
    const id = this[kId];
    switch (kindOf(s, id)) {
      case ATTRIBUTE:
        return N.attrNodeValue(s.idx, id);
      case DOCUMENT:
      case DOCTYPE:
        return null;
      default:
        return N.textContent(s.idx, id);
    }
  }

  set textContent(value: string | null) {
    const s = this[kState];
    const kind = kindOf(s, this[kId]);
    if (kind === ELEMENT || kind === FRAGMENT) {
      const str = value === null || value === undefined ? "" : `${value}`;
      replaceAll(str === "" ? null : wrap(s, N.createText(s.idx, TEXT, str)), this);
    } else {
      setStringValue(this, value);
    }
  }

  normalize(): void {
    const s = this[kState];
    const root = this[kId];
    let id = firstOf(s, root);
    while (id !== 0) {
      if (kindOf(s, id) !== TEXT) {
        id = nextPreorder(s, id, root);
        continue;
      }
      // A run of adjacent text nodes. Each empty one is removed and each other one merged into
      // its previous sibling, which is always the first that stays; its data is written once.
      const parent = parentOf(s, id);
      const parts: string[] = [];
      let head = 0;
      let length = 0;
      let n = id;
      for (let next = 0; n !== 0 && kindOf(s, n) === TEXT; n = next) {
        next = nextOf(s, n);
        const data = N.getData(s.idx, n);
        if (data.length === 0) {
          removeNode(wrap(s, n)!);
          continue;
        }
        parts.push(data);
        if (head === 0) {
          head = n;
        } else {
          if (s.ranges !== null) charDataHooks.merged?.(s, head, n, length);
          removeNode(wrap(s, n)!);
        }
        length += data.length;
      }
      if (parts.length > 1) {
        N.setData(s.idx, head, parts.join(""));
        s.version++;
      }
      id = n !== 0 ? n : nextSkippingChildren(s, parent, root);
    }
  }

  cloneNode(deep = false): Node {
    const s = this[kState];
    return wrap(s, N.cloneNode(s.idx, this[kId], s.idx, !!deep))!;
  }

  isEqualNode(other: Node | null): boolean {
    needArgs(arguments.length, 1, "Node.isEqualNode");
    if (other === null || other === undefined) return false;
    assertNode(other);
    return N.nodesEqual(this[kState].idx, this[kId], other[kState].idx, other[kId]);
  }

  isSameNode(other: Node | null): boolean {
    needArgs(arguments.length, 1, "Node.isSameNode");
    return this === other;
  }

  compareDocumentPosition(other: Node): number {
    needArgs(arguments.length, 1, "Node.compareDocumentPosition");
    assertNode(other);
    if (this === other) return 0;
    let s1 = other[kState];
    let n1 = other[kId];
    let s2 = this[kState];
    let n2 = this[kId];
    let attr1 = 0;
    let attr2 = 0;
    if (kindOf(s1, n1) === ATTRIBUTE) {
      attr1 = n1;
      n1 = extraOf(s1, n1);
    }
    if (kindOf(s2, n2) === ATTRIBUTE) {
      attr2 = n2;
      n2 = extraOf(s2, n2);
      if (attr1 !== 0 && n1 !== 0 && s1 === s2 && n1 === n2) {
        const i1 = N.attrNodeIndex(s1.idx, n1, attr1);
        const i2 = N.attrNodeIndex(s2.idx, n2, attr2);
        return i1 < i2 ? 0x20 | 0x02 : 0x20 | 0x04;
      }
    }
    if (n1 === 0 || n2 === 0 || s1 !== s2 || rootOf(s1, n1) !== rootOf(s2, n2)) {
      // Disconnected: any consistent order will do. Order by document, then by id.
      const before = s1 === s2 ? (attr1 || n1 || other[kId]) < (attr2 || n2 || this[kId]) : s1.idx < s2.idx;
      return 0x01 | 0x20 | (before ? 0x02 : 0x04);
    }
    const s = s1;
    if ((n1 !== n2 && isAncestor(s, n1, n2) && attr1 === 0) || (n1 === n2 && attr2 !== 0)) return 0x08 | 0x02;
    if ((n1 !== n2 && isAncestor(s, n2, n1) && attr2 === 0) || (n1 === n2 && attr1 !== 0)) return 0x10 | 0x04;
    return isPreceding(s, n1, n2) ? 0x02 : 0x04;
  }

  contains(other: Node | null): boolean {
    needArgs(arguments.length, 1, "Node.contains");
    if (other === null || other === undefined) return false;
    assertNode(other);
    if (other[kState] !== this[kState]) return false;
    return other === this || isAncestor(this[kState], this[kId], other[kId]);
  }

  lookupPrefix(namespace: string | null): string | null {
    needArgs(arguments.length, 1, "Node.lookupPrefix");
    if (namespace === null || namespace === undefined || namespace === "") return null;
    const el = namespaceContext(this);
    return el === 0 ? null : N.lookupPrefix(this[kState].idx, el, `${namespace}`);
  }

  lookupNamespaceURI(prefix: string | null): string | null {
    needArgs(arguments.length, 1, "Node.lookupNamespaceURI");
    const p = prefix === null || prefix === undefined ? "" : `${prefix}`;
    const el = namespaceContext(this);
    if (el === 0) return null;
    return N.lookupNamespace(this[kState].idx, el, p);
  }

  isDefaultNamespace(namespace: string | null): boolean {
    needArgs(arguments.length, 1, "Node.isDefaultNamespace");
    const ns = namespace === null || namespace === undefined || namespace === "" ? null : `${namespace}`;
    return this.lookupNamespaceURI(null) === ns;
  }

  insertBefore(node: Node, child: Node | null): Node {
    needArgs(arguments.length, 2, "Node.insertBefore");
    assertNode(node);
    if (child !== null && child !== undefined) assertNode(child);
    return preInsert(node, this, child ?? null);
  }

  appendChild(node: Node): Node {
    needArgs(arguments.length, 1, "Node.appendChild");
    assertNode(node);
    return preInsert(node, this, null);
  }

  replaceChild(node: Node, child: Node): Node {
    needArgs(arguments.length, 2, "Node.replaceChild");
    assertNode(node);
    assertNode(child);
    return replaceChild(child, node, this);
  }

  removeChild(child: Node): Node {
    needArgs(arguments.length, 1, "Node.removeChild");
    assertNode(child);
    if (child[kState] !== this[kState] || parentOf(child[kState], child[kId]) !== this[kId]) {
      throw domError("NotFoundError", "The node to be removed is not a child of this node.");
    }
    removeNode(child);
    return child;
  }
}

for (const [name, value] of Object.entries({
  ELEMENT_NODE: 1,
  ATTRIBUTE_NODE: 2,
  TEXT_NODE: 3,
  CDATA_SECTION_NODE: 4,
  ENTITY_REFERENCE_NODE: 5,
  ENTITY_NODE: 6,
  PROCESSING_INSTRUCTION_NODE: 7,
  COMMENT_NODE: 8,
  DOCUMENT_NODE: 9,
  DOCUMENT_TYPE_NODE: 10,
  DOCUMENT_FRAGMENT_NODE: 11,
  NOTATION_NODE: 12,
  DOCUMENT_POSITION_DISCONNECTED: 0x01,
  DOCUMENT_POSITION_PRECEDING: 0x02,
  DOCUMENT_POSITION_FOLLOWING: 0x04,
  DOCUMENT_POSITION_CONTAINS: 0x08,
  DOCUMENT_POSITION_CONTAINED_BY: 0x10,
  DOCUMENT_POSITION_IMPLEMENTATION_SPECIFIC: 0x20,
})) {
  Object.defineProperty(Node, name, { value, enumerable: true, writable: false, configurable: false });
  Object.defineProperty(Node.prototype, name, { value, enumerable: true, writable: false, configurable: false });
}

/** Character-data operations Node needs before chardata.ts has loaded. */
export const charDataHooks: {
  replace: (node: Node, offset: number, count: number, data: string) => void;
  /** normalize() is about to merge text node `from` into `into`, after its first `length` code units. */
  merged: ((s: DocState, into: number, from: number, length: number) => void) | null;
} = {
  replace: () => {
    throw new Error("domparser: chardata.ts not loaded");
  },
  merged: null,
};

function setStringValue(node: Node, value: string | null): void {
  const s = node[kState];
  const id = node[kId];
  const str = value === null || value === undefined ? "" : `${value}`;
  switch (kindOf(s, id)) {
    case ATTRIBUTE:
      N.setAttrNodeValue(s.idx, id, str);
      s.version++;
      break;
    case TEXT:
    case CDATA:
    case PI:
    case COMMENT:
      charDataHooks.replace(node, 0, -1, str);
      break;
  }
}

export function assertNode(x: unknown): asserts x is Node {
  if (x === null || x === undefined || (x as Node)[kState] === undefined) {
    throw new TypeError("Argument is not a Node.");
  }
}

/** The element whose namespace scope applies to `node`, or 0. */
function namespaceContext(node: Node): number {
  const s = node[kState];
  const id = node[kId];
  switch (kindOf(s, id)) {
    case ELEMENT:
      return id;
    case DOCUMENT: {
      for (let c = firstOf(s, id); c !== 0; c = nextOf(s, c)) if (kindOf(s, c) === ELEMENT) return c;
      return 0;
    }
    case DOCTYPE:
    case FRAGMENT:
      return 0;
    case ATTRIBUTE:
      return extraOf(s, id);
    default: {
      const p = parentOf(s, id);
      return p !== 0 && kindOf(s, p) === ELEMENT ? p : 0;
    }
  }
}

/** Whether `a` is a strict ancestor of `b`. */
export function isAncestor(s: DocState, a: number, b: number): boolean {
  for (let p = parentOf(s, b); p !== 0; p = parentOf(s, p)) if (p === a) return true;
  return false;
}

/** Whether `a` comes before `b` in tree order. Both are in the same tree and neither contains the other. */
export function isPreceding(s: DocState, a: number, b: number): boolean {
  const chainA: number[] = [];
  for (let n = a; n !== 0; n = parentOf(s, n)) chainA.push(n);
  const chainB: number[] = [];
  for (let n = b; n !== 0; n = parentOf(s, n)) chainB.push(n);
  let i = chainA.length - 1;
  let j = chainB.length - 1;
  while (i >= 0 && j >= 0 && chainA[i] === chainB[j]) {
    i--;
    j--;
  }
  if (i < 0) return true;
  if (j < 0) return false;
  const ca = chainA[i]!;
  const cb = chainB[j]!;
  for (let n = nextOf(s, ca); n !== 0; n = nextOf(s, n)) if (n === cb) return true;
  return false;
}

// ---- mutation algorithms ----

function hasChildOfKind(s: DocState, parent: number, kind: number, except = 0): boolean {
  for (let c = firstOf(s, parent); c !== 0; c = nextOf(s, c)) if (c !== except && kindOf(s, c) === kind) return true;
  return false;
}

function kindFollows(s: DocState, child: number, kind: number): boolean {
  for (let c = nextOf(s, child); c !== 0; c = nextOf(s, c)) if (kindOf(s, c) === kind) return true;
  return false;
}

function kindPrecedes(s: DocState, child: number, kind: number): boolean {
  for (let c = prevOf(s, child); c !== 0; c = prevOf(s, c)) if (kindOf(s, c) === kind) return true;
  return false;
}

const hierarchy = (message: string) => domError("HierarchyRequestError", message);

/** Steps shared by "ensure pre-insert validity" and "replace": everything but the document-parent rules. */
function checkParentAndNode(node: Node, parent: Node, child: Node | null): void {
  const ps = parent[kState];
  const pid = parent[kId];
  const pk = kindOf(ps, pid);
  if (pk !== DOCUMENT && pk !== FRAGMENT && pk !== ELEMENT) throw hierarchy("This node type does not support children.");
  if (node[kState] === ps) {
    // Host-including inclusive ancestor: template contents count their host as a parent.
    const nid = node[kId];
    for (let p = pid; p !== 0;) {
      if (p === nid) throw hierarchy("The new child is an ancestor of the parent.");
      const up = parentOf(ps, p);
      p = up !== 0 ? up : kindOf(ps, p) === FRAGMENT ? extraOf(ps, p) : 0;
    }
  }
  if (child !== null && (child[kState] !== ps || parentOf(ps, child[kId]) !== pid)) {
    throw domError("NotFoundError", "The reference node is not a child of this node.");
  }
  const nk = kindOf(node[kState], node[kId]);
  if (nk !== FRAGMENT && nk !== DOCTYPE && nk !== ELEMENT && nk !== TEXT && nk !== CDATA && nk !== PI && nk !== COMMENT) {
    throw hierarchy("This node type cannot be inserted.");
  }
  if (((nk === TEXT || nk === CDATA) && pk === DOCUMENT) || (nk === DOCTYPE && pk !== DOCUMENT)) {
    throw hierarchy("This node cannot be inserted here.");
  }
}

export function ensurePreInsertValidity(node: Node, parent: Node, child: Node | null): void {
  checkParentAndNode(node, parent, child);
  const ps = parent[kState];
  const pid = parent[kId];
  if (kindOf(ps, pid) !== DOCUMENT) return;
  const ns = node[kState];
  const nid = node[kId];
  const cid = child === null ? 0 : child[kId];
  switch (kindOf(ns, nid)) {
    case FRAGMENT: {
      let elements = 0;
      for (let c = firstOf(ns, nid); c !== 0; c = nextOf(ns, c)) {
        const k = kindOf(ns, c);
        if (k === ELEMENT) elements++;
        else if (k === TEXT || k === CDATA) throw hierarchy("A document cannot have text children.");
      }
      if (elements > 1) throw hierarchy("A document can have only one element child.");
      if (elements === 1 && (hasChildOfKind(ps, pid, ELEMENT) || (cid !== 0 && (kindOf(ps, cid) === DOCTYPE || kindFollows(ps, cid, DOCTYPE))))) {
        throw hierarchy("A document can have only one element child, after its doctype.");
      }
      break;
    }
    case ELEMENT:
      if (hasChildOfKind(ps, pid, ELEMENT) || (cid !== 0 && (kindOf(ps, cid) === DOCTYPE || kindFollows(ps, cid, DOCTYPE)))) {
        throw hierarchy("A document can have only one element child, after its doctype.");
      }
      break;
    case DOCTYPE:
      if (hasChildOfKind(ps, pid, DOCTYPE) || (cid !== 0 ? kindPrecedes(ps, cid, ELEMENT) : hasChildOfKind(ps, pid, ELEMENT))) {
        throw hierarchy("A document can have only one doctype, before its element.");
      }
      break;
  }
}

/** Validity of replacing every child of `parent` with `node`: as an insert into an empty parent. */
export function ensureReplaceAllValidity(node: Node, parent: Node): void {
  checkParentAndNode(node, parent, null);
  if (kindOf(parent[kState], parent[kId]) !== DOCUMENT || kindOf(node[kState], node[kId]) !== FRAGMENT) return;
  const ns = node[kState];
  let elements = 0;
  for (let c = firstOf(ns, node[kId]); c !== 0; c = nextOf(ns, c)) {
    const k = kindOf(ns, c);
    if (k === ELEMENT) elements++;
    else if (k === TEXT || k === CDATA) throw hierarchy("A document cannot have text children.");
  }
  if (elements > 1) throw hierarchy("A document can have only one element child.");
}

export function preInsert(node: Node, parent: Node, child: Node | null): Node {
  ensurePreInsertValidity(node, parent, child);
  let before = child === null ? 0 : child[kId];
  if (child === node) before = nextOf(node[kState], node[kId]);
  insertNode(node, parent, before);
  return node;
}

/** Moves `node` and its subtree into document `dst`, re-pointing any wrappers. */
export function adoptInto(node: Node, dst: DocState): void {
  const src = node[kState];
  if (parentOf(src, node[kId]) !== 0) removeNode(node);
  if (src === dst) return;
  const pairs = N.adopt(src.idx, node[kId], dst.idx);
  for (let i = 0; i < pairs.length; i += 2) {
    const w = peekWrap(src, pairs[i]!);
    if (w !== undefined) {
      setWrap(src, pairs[i]!, undefined);
      w[kState] = dst;
      w[kId] = pairs[i + 1]!;
      setWrap(dst, pairs[i + 1]!, w);
    }
  }
  // Iterators follow their nodes: both documents now share one registry.
  if (src.iterators !== null) dst.iterators = src.iterators = mergeSets(src.iterators, dst.iterators);
  src.version++;
  dst.version++;
  if (src.ranges !== null) hooks.adopted?.(src);
}

function mergeSets<T>(a: Set<T>, b: Set<T> | null): Set<T> {
  if (b !== null && b !== a) for (const x of b) a.add(x);
  return a;
}

/** "Insert" `node` into `parent` before the child with id `before` (0 appends). No validation. */
export function insertNode(node: Node, parent: Node, before: number): void {
  const ps = parent[kState];
  const pid = parent[kId];
  const fs = node[kState];
  const fid = node[kId];
  if (kindOf(fs, fid) !== FRAGMENT) {
    // Ranges in the parent shift before the node leaves its old place, as "insert" orders it.
    if (ps.ranges !== null && before !== 0) hooks.inserting?.(ps, pid, indexOf(ps, before), 1);
    adoptInto(node, ps);
    N.insertBefore(ps.idx, pid, node[kId], before);
  } else if (firstOf(fs, fid) === 0) {
    return;
  } else if (fs !== ps) {
    // The children move to the parent's document one by one; the fragment itself stays in its own.
    for (let c = firstOf(fs, fid); c !== 0; c = firstOf(fs, fid)) insertNode(wrap(fs, c)!, parent, before);
    return;
  } else {
    if (ps.ranges !== null) {
      const count = childCount(ps, fid);
      // The fragment's children leave it, last first so the indices stay valid.
      if (hooks.removing !== null) for (let c = lastOf(ps, fid), i = count - 1; c !== 0; c = prevOf(ps, c), i--) hooks.removing(ps, c, fid, i);
      if (before !== 0) hooks.inserting?.(ps, pid, indexOf(ps, before), count);
    }
    N.moveChildren(ps.idx, fid, pid, before);
  }
  ps.version++;
}

/** "Remove" `node` from its parent. */
export function removeNode(node: Node): void {
  const s = node[kState];
  const id = node[kId];
  const parent = parentOf(s, id);
  if (parent === 0) return;
  if (s.ranges !== null) hooks.removing?.(s, id, parent, indexOf(s, id));
  if (s.iterators !== null) hooks.iteratorRemoving?.(s, id);
  N.detach(s.idx, id);
  s.version++;
}

export function replaceChild(child: Node, node: Node, parent: Node): Node {
  checkParentAndNode(node, parent, child);
  const ps = parent[kState];
  const pid = parent[kId];
  const cid = child[kId];
  if (kindOf(ps, pid) === DOCUMENT) {
    const ns = node[kState];
    const nid = node[kId];
    switch (kindOf(ns, nid)) {
      case FRAGMENT: {
        let elements = 0;
        for (let c = firstOf(ns, nid); c !== 0; c = nextOf(ns, c)) {
          const k = kindOf(ns, c);
          if (k === ELEMENT) elements++;
          else if (k === TEXT || k === CDATA) throw hierarchy("A document cannot have text children.");
        }
        if (elements > 1) throw hierarchy("A document can have only one element child.");
        if (elements === 1 && (hasChildOfKind(ps, pid, ELEMENT, cid) || kindFollows(ps, cid, DOCTYPE))) {
          throw hierarchy("A document can have only one element child, after its doctype.");
        }
        break;
      }
      case ELEMENT:
        if (hasChildOfKind(ps, pid, ELEMENT, cid) || kindFollows(ps, cid, DOCTYPE)) {
          throw hierarchy("A document can have only one element child, after its doctype.");
        }
        break;
      case DOCTYPE:
        if (hasChildOfKind(ps, pid, DOCTYPE, cid) || kindPrecedes(ps, cid, ELEMENT)) {
          throw hierarchy("A document can have only one doctype, before its element.");
        }
        break;
    }
  }
  let reference = nextOf(ps, cid);
  if (node[kState] === ps && reference === node[kId]) reference = nextOf(ps, reference);
  removeNode(child);
  insertNode(node, parent, reference);
  return child;
}

/** "Replace all" children of `parent` with `node` (or nothing). */
export function replaceAll(node: Node | null, parent: Node): void {
  const s = parent[kState];
  const pid = parent[kId];
  if (firstOf(s, pid) !== 0) {
    if (s.ranges !== null || s.iterators !== null) {
      for (let c = lastOf(s, pid); c !== 0; c = lastOf(s, pid)) removeNode(wrap(s, c)!);
    } else {
      N.removeChildren(s.idx, pid);
      s.version++;
    }
  }
  if (node !== null) insertNode(node, parent, 0);
}

/** "Convert nodes into a node": strings become text nodes; several nodes become a fragment. */
export function nodesToNode(s: DocState, nodes: unknown[]): Node {
  const converted: Node[] = nodes.map((n) =>
    n !== null && typeof n === "object" && (n as Node)[kState] !== undefined ? (n as Node) : wrap(s, N.createText(s.idx, TEXT, `${n as string}`))!,
  );
  if (converted.length === 1) return converted[0]!;
  const fragment = wrap(s, N.createFragment(s.idx))!;
  for (const n of converted) preInsert(n, fragment, null);
  return fragment;
}

// ---- NodeList ----

const kList = Symbol("list");
type Snapshot = [DocState, number[]];

/**
 * Live lists recompute lazily when their document's mutation counter moves. A live list is
 * wrapped in a proxy so that `list[i]` and the list's own property keys track the tree, as
 * WebIDL requires; a static list holds its items as own properties and needs no proxy.
 */
export class NodeList {
  declare [kList]: { s: DocState; version: number; compute: (() => Snapshot) | null; ids: number[] };
  [index: number]: Node;

  constructor(tok?: symbol, s?: DocState, compute?: (() => Snapshot) | null, ids?: number[]) {
    if (tok !== INTERNAL) throw new TypeError("Illegal constructor");
    this[kList] = { s: s!, version: -1, compute: compute ?? null, ids: ids ?? [] };
    if (compute === null || compute === undefined) {
      // Plain assignment keeps the items in fast indexed storage; defining each as read-only
      // costs about ten times as much for a large result.
      const items = this as unknown as Record<number, Node>;
      for (let i = 0; i < ids!.length; i++) items[i] = wrap(s!, ids![i]!)!;
    }
  }

  get length(): number {
    return listIds(this).length;
  }

  item(index: number): Node | null {
    needArgs(arguments.length, 1, "NodeList.item");
    const l = this[kList];
    const ids = listIds(this);
    const i = index >>> 0;
    return i < ids.length ? wrap(l.s, ids[i]!) : null;
  }

  declare keys: () => IterableIterator<number>;
  declare values: () => IterableIterator<Node>;
  declare entries: () => IterableIterator<[number, Node]>;
  declare forEach: (callback: (value: Node, index: number, list: NodeList) => void, thisArg?: unknown) => void;
  declare [Symbol.iterator]: () => IterableIterator<Node>;
}
Object.defineProperty(NodeList.prototype, Symbol.toStringTag, { value: "NodeList", configurable: true });

/**
 * WebIDL: an interface with indexed properties iterates with the Array iterator, and a
 * value-iterable one takes keys, values, entries and forEach from Array.prototype too.
 */
export function useArrayIteration(proto: object, iterable: boolean): void {
  const names: (string | symbol)[] = iterable ? ["keys", "values", "entries", "forEach", Symbol.iterator] : [Symbol.iterator];
  for (const name of names) {
    Object.defineProperty(proto, name, {
      value: (Array.prototype as unknown as Record<string | symbol, unknown>)[name],
      writable: true,
      enumerable: typeof name === "string",
      configurable: true,
    });
  }
}

useArrayIteration(NodeList.prototype, true);

/** A canonical array index ("0", "17"), or -1. */
export function toIndex(p: string): number {
  const length = p.length;
  if (length === 0 || length > 10) return -1;
  const first = p.charCodeAt(0);
  if (first < 48 || first > 57 || (first === 48 && length > 1)) return -1;
  for (let i = 1; i < length; i++) {
    const ch = p.charCodeAt(i);
    if (ch < 48 || ch > 57) return -1;
  }
  const n = +p;
  return n < 4294967295 ? n : -1;
}

/** Names a collection exposes as properties besides its indices. */
export const kNames = Symbol("names");
interface Indexed {
  readonly length: number;
  item(index: number): unknown;
  [kNames]?: () => string[];
  namedItem?: (name: string) => unknown;
}

const liveHandler: ProxyHandler<Indexed> = {
  get(target, prop) {
    if (typeof prop === "string") {
      const i = toIndex(prop);
      if (i >= 0) return target.item(i) ?? undefined;
      if (target[kNames] !== undefined && !(prop in target)) return target.namedItem!(prop) ?? undefined;
    }
    return Reflect.get(target, prop, target);
  },
  set(target, prop, value) {
    if (typeof prop === "string" && toIndex(prop) >= 0) return false;
    if (typeof prop === "string" && target[kNames] !== undefined && !(prop in target) && target[kNames]().includes(prop)) return false;
    return Reflect.set(target, prop, value, target);
  },
  has(target, prop) {
    if (typeof prop === "string") {
      const i = toIndex(prop);
      if (i >= 0) return i < target.length;
      if (target[kNames]?.().includes(prop)) return true;
    }
    return Reflect.has(target, prop);
  },
  ownKeys(target) {
    const keys: (string | symbol)[] = [];
    for (let i = 0, n = target.length; i < n; i++) keys.push(String(i));
    if (target[kNames] !== undefined) for (const name of target[kNames]()) if (!keys.includes(name)) keys.push(name);
    for (const k of Reflect.ownKeys(target)) if (!keys.includes(k)) keys.push(k);
    return keys;
  },
  getOwnPropertyDescriptor(target, prop) {
    if (typeof prop === "string") {
      const i = toIndex(prop);
      if (i >= 0) {
        const value = target.item(i);
        return value === null || value === undefined ? undefined : { value, writable: false, enumerable: true, configurable: true };
      }
      if (target[kNames] !== undefined && !Reflect.has(target, prop) && target[kNames]().includes(prop)) {
        return { value: target.namedItem!(prop), writable: false, enumerable: false, configurable: true };
      }
    }
    return Reflect.getOwnPropertyDescriptor(target, prop);
  },
  defineProperty(target, prop, descriptor) {
    if (typeof prop === "string" && toIndex(prop) >= 0) return false;
    if (typeof prop === "string" && target[kNames] !== undefined && !Reflect.has(target, prop) && target[kNames]().includes(prop)) return false;
    return Reflect.defineProperty(target, prop, descriptor);
  },
  deleteProperty(target, prop) {
    if (typeof prop === "string") {
      const i = toIndex(prop);
      if (i >= 0) return i >= target.length;
      if (target[kNames] !== undefined && !Reflect.has(target, prop) && target[kNames]().includes(prop)) return false;
    }
    return Reflect.deleteProperty(target, prop);
  },
};

export function liveProxy<T extends Indexed>(target: T): T {
  return new Proxy(target, liveHandler as ProxyHandler<T>);
}

let indexGetters = 0;
/** Makes sure `proto[0..n)` are index getters. Used by DOMTokenList, whose indices are rarely read. */
export function ensureIndexGetters(protos: object[], n: number): void {
  for (; indexGetters < n; indexGetters++) {
    const i = indexGetters;
    for (const proto of protos) {
      Object.defineProperty(proto, i, {
        get(this: { item(i: number): unknown }) {
          return this.item(i) ?? undefined;
        },
        enumerable: false,
        configurable: true,
      });
    }
  }
}
/** Prototypes of the classes that use index getters. */
export const liveListProtos: object[] = [];

function listIds(list: NodeList): number[] {
  const l = list[kList];
  if (l.compute !== null) {
    if (l.version !== l.s.version) {
      const [s, ids] = l.compute();
      l.s = s;
      l.ids = ids;
      l.version = s.version;
    }
  }
  return l.ids;
}

/** A static NodeList of `ids` in document `s`. */
export function staticNodeList(s: DocState, ids: ArrayLike<number>): NodeList {
  return new NodeList(INTERNAL, s, null, Array.from(ids));
}

export { kChildNodes };
