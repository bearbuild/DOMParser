// NodeIterator, TreeWalker and NodeFilter (https://dom.spec.whatwg.org/#traversal).

import { type DocState, INTERNAL, domError, kId, kState, lastOf, nextOf, nextPreorder, parentOf, prevOf, wrap } from "./internals.ts";
import { Node, assertNode, hooks, isAncestor } from "./node.ts";
import { factories } from "./document.ts";

export const NodeFilter = {
  FILTER_ACCEPT: 1,
  FILTER_REJECT: 2,
  FILTER_SKIP: 3,
  SHOW_ALL: 0xffffffff,
  SHOW_ELEMENT: 0x1,
  SHOW_ATTRIBUTE: 0x2,
  SHOW_TEXT: 0x4,
  SHOW_CDATA_SECTION: 0x8,
  SHOW_ENTITY_REFERENCE: 0x10,
  SHOW_ENTITY: 0x20,
  SHOW_PROCESSING_INSTRUCTION: 0x40,
  SHOW_COMMENT: 0x80,
  SHOW_DOCUMENT: 0x100,
  SHOW_DOCUMENT_TYPE: 0x200,
  SHOW_DOCUMENT_FRAGMENT: 0x400,
  SHOW_NOTATION: 0x800,
} as const;

const ACCEPT = 1;
const REJECT = 2;
const SKIP = 3;

type Filter = ((node: Node) => number) | { acceptNode(node: Node): number } | null;
interface Traverser {
  whatToShow: number;
  filter: Filter;
  active: boolean;
}

const kT = Symbol("traverser");

function runFilter(t: Traverser, node: Node): number {
  if (t.active) throw domError("InvalidStateError", "The filter is already running.");
  if (((1 << (node.nodeType - 1)) & t.whatToShow) === 0) return SKIP;
  const filter = t.filter;
  if (filter === null) return ACCEPT;
  t.active = true;
  try {
    let result: unknown;
    if (typeof filter === "function") {
      result = filter(node);
    } else {
      const accept = filter.acceptNode;
      if (typeof accept !== "function") throw new TypeError("NodeFilter.acceptNode is not a function.");
      result = accept.call(filter, node);
    }
    return Number(result) & 0xffff;
  } finally {
    t.active = false;
  }
}

function checkFilter(filter: unknown): Filter {
  if (filter === null || filter === undefined) return null;
  if (typeof filter !== "function" && typeof filter !== "object") throw new TypeError("The filter is not a function or an object.");
  return filter as Filter;
}

/** Following node of `node` within `root`'s subtree. */
function following(root: Node, node: Node): Node | null {
  const s = node[kState];
  return root[kState] === s ? wrap(s, nextPreorder(s, node[kId], root[kId])) : null;
}

/** Preceding node of `node` within `root`'s subtree. */
function preceding(root: Node, node: Node): Node | null {
  if (node === root) return null;
  const s = node[kState];
  let p = prevOf(s, node[kId]);
  if (p === 0) return wrap(s, parentOf(s, node[kId]));
  for (let c = lastOf(s, p); c !== 0; c = lastOf(s, p)) p = c;
  return wrap(s, p);
}

export class NodeIterator {
  declare [kT]: Traverser & { root: Node; reference: Node; before: boolean };

  constructor(tok?: symbol, root?: Node, whatToShow?: number, filter?: Filter) {
    if (tok !== INTERNAL) throw new TypeError("Illegal constructor");
    this[kT] = { root: root!, reference: root!, before: true, whatToShow: whatToShow!, filter: filter!, active: false };
  }

  get root(): Node {
    return this[kT].root;
  }

  get referenceNode(): Node {
    return this[kT].reference;
  }

  get pointerBeforeReferenceNode(): boolean {
    return this[kT].before;
  }

  get whatToShow(): number {
    return this[kT].whatToShow;
  }

  get filter(): Filter {
    return this[kT].filter;
  }

  nextNode(): Node | null {
    const t = this[kT];
    let node: Node | null = t.reference;
    let before = t.before;
    for (;;) {
      if (!before) {
        node = following(t.root, node);
        if (node === null) return null;
      } else {
        before = false;
      }
      if (runFilter(t, node) === ACCEPT) break;
    }
    t.reference = node;
    t.before = before;
    return node;
  }

  previousNode(): Node | null {
    const t = this[kT];
    let node: Node | null = t.reference;
    let before = t.before;
    for (;;) {
      if (before) {
        node = preceding(t.root, node);
        if (node === null) return null;
      } else {
        before = true;
      }
      if (runFilter(t, node) === ACCEPT) break;
    }
    t.reference = node;
    t.before = before;
    return node;
  }

  detach(): void {}
}

/** The NodeIterator pre-removing steps for every iterator that may hold a node of document `s`. */
hooks.iteratorRemoving = (s: DocState, removed: number) => {
  for (const ref of s.iterators!) {
    const it = ref.deref() as NodeIterator | undefined;
    if (it === undefined) {
      s.iterators!.delete(ref);
      continue;
    }
    const t = it[kT];
    const reference = t.reference;
    if (reference[kState] !== s || t.root[kState] !== s) continue;
    const rid = reference[kId];
    // Only nodes inside the root matter: the reference never leaves the root's subtree.
    if (!isAncestor(s, t.root[kId], removed) || (rid !== removed && !isAncestor(s, removed, rid))) continue;
    if (t.before) {
      // First node after the removed subtree that is still inside the root.
      let next = 0;
      for (let n = removed; n !== t.root[kId] && n !== 0; n = parentOf(s, n)) {
        const sibling = nextOf(s, n);
        if (sibling !== 0) {
          next = sibling;
          break;
        }
      }
      if (next !== 0) {
        t.reference = wrap(s, next)!;
        continue;
      }
      t.before = false;
    }
    let p = prevOf(s, removed);
    if (p === 0) {
      t.reference = wrap(s, parentOf(s, removed))!;
    } else {
      for (let c = lastOf(s, p); c !== 0; c = lastOf(s, p)) p = c;
      t.reference = wrap(s, p)!;
    }
  }
};

export class TreeWalker {
  declare [kT]: Traverser & { root: Node; current: Node };

  constructor(tok?: symbol, root?: Node, whatToShow?: number, filter?: Filter) {
    if (tok !== INTERNAL) throw new TypeError("Illegal constructor");
    this[kT] = { root: root!, current: root!, whatToShow: whatToShow!, filter: filter!, active: false };
  }

  get root(): Node {
    return this[kT].root;
  }

  get whatToShow(): number {
    return this[kT].whatToShow;
  }

  get filter(): Filter {
    return this[kT].filter;
  }

  get currentNode(): Node {
    return this[kT].current;
  }

  set currentNode(node: Node) {
    assertNode(node);
    this[kT].current = node;
  }

  parentNode(): Node | null {
    const t = this[kT];
    let node: Node | null = t.current;
    while (node !== null && node !== t.root) {
      node = node.parentNode;
      if (node !== null && runFilter(t, node) === ACCEPT) {
        t.current = node;
        return node;
      }
    }
    return null;
  }

  firstChild(): Node | null {
    return traverseChildren(this[kT], true);
  }

  lastChild(): Node | null {
    return traverseChildren(this[kT], false);
  }

  previousSibling(): Node | null {
    return traverseSiblings(this[kT], false);
  }

  nextSibling(): Node | null {
    return traverseSiblings(this[kT], true);
  }

  previousNode(): Node | null {
    const t = this[kT];
    let node = t.current;
    while (node !== t.root) {
      let sibling = node.previousSibling;
      while (sibling !== null) {
        node = sibling;
        let result = runFilter(t, node);
        while (result !== REJECT && node.lastChild !== null) {
          node = node.lastChild;
          result = runFilter(t, node);
        }
        if (result === ACCEPT) {
          t.current = node;
          return node;
        }
        sibling = node.previousSibling;
      }
      const parent = node.parentNode;
      if (node === t.root || parent === null) return null;
      node = parent;
      if (runFilter(t, node) === ACCEPT) {
        t.current = node;
        return node;
      }
    }
    return null;
  }

  nextNode(): Node | null {
    const t = this[kT];
    let node = t.current;
    let result = ACCEPT;
    for (;;) {
      while (result !== REJECT && node.firstChild !== null) {
        node = node.firstChild;
        result = runFilter(t, node);
        if (result === ACCEPT) {
          t.current = node;
          return node;
        }
      }
      let sibling: Node | null = null;
      let temporary: Node | null = node;
      while (temporary !== null) {
        if (temporary === t.root) return null;
        sibling = temporary.nextSibling;
        if (sibling !== null) {
          node = sibling;
          break;
        }
        temporary = temporary.parentNode;
      }
      if (sibling === null) return null;
      result = runFilter(t, node);
      if (result === ACCEPT) {
        t.current = node;
        return node;
      }
    }
  }
}

function traverseChildren(t: Traverser & { root: Node; current: Node }, first: boolean): Node | null {
  let node: Node | null = first ? t.current.firstChild : t.current.lastChild;
  while (node !== null) {
    const result = runFilter(t, node);
    if (result === ACCEPT) {
      t.current = node;
      return node;
    }
    if (result === SKIP) {
      const child: Node | null = first ? node.firstChild : node.lastChild;
      if (child !== null) {
        node = child;
        continue;
      }
    }
    while (node !== null) {
      const sibling: Node | null = first ? node.nextSibling : node.previousSibling;
      if (sibling !== null) {
        node = sibling;
        break;
      }
      const parent: Node | null = node.parentNode;
      if (parent === null || parent === t.root || parent === t.current) return null;
      node = parent;
    }
  }
  return null;
}

function traverseSiblings(t: Traverser & { root: Node; current: Node }, next: boolean): Node | null {
  let node = t.current;
  if (node === t.root) return null;
  for (;;) {
    let sibling = next ? node.nextSibling : node.previousSibling;
    while (sibling !== null) {
      node = sibling;
      const result = runFilter(t, node);
      if (result === ACCEPT) {
        t.current = node;
        return node;
      }
      sibling = next ? node.firstChild : node.lastChild;
      if (result === REJECT || sibling === null) sibling = next ? node.nextSibling : node.previousSibling;
    }
    const parent = node.parentNode;
    if (parent === null || parent === t.root) return null;
    node = parent;
    if (runFilter(t, node) === ACCEPT) return null;
  }
}

factories.createNodeIterator = (root, whatToShow, filter) => {
  const it = new NodeIterator(INTERNAL, root, whatToShow, checkFilter(filter));
  const s = root[kState];
  (s.iterators ??= new Set()).add(new WeakRef(it));
  return it;
};
factories.createTreeWalker = (root, whatToShow, filter) => new TreeWalker(INTERNAL, root, whatToShow, checkFilter(filter));

Object.defineProperty(NodeIterator.prototype, Symbol.toStringTag, { value: "NodeIterator", configurable: true });
Object.defineProperty(TreeWalker.prototype, Symbol.toStringTag, { value: "TreeWalker", configurable: true });
