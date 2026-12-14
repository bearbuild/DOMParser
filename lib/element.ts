// Element, Attr, and the collections that hang off them.

import {
  ATTRIBUTE,
  type DocState,
  ELEMENT,
  DOCUMENT,
  INTERNAL,
  N,
  NS_HTML,
  NS_SVG,
  type QInfo,
  asciiLower,
  atomOf,
  ctors,
  domError,
  elementCtor,
  extraOf,
  firstOf,
  kId,
  kState,
  kindOf,
  lastOf,
  nameOf,
  needArgs,
  nextOf,
  nextPreorder,
  parentOf,
  prevOf,
  qinfo,
  qnameId,
  wrap,
} from "./internals.ts";
import {
  Node,
  NodeList,
  adoptInto,
  assertNode,
  ensureIndexGetters,
  ensureReplaceAllValidity,
  kNames,
  useArrayIteration,
  liveListProtos,
  liveProxy,
  nodesToNode,
  preInsert,
  removeNode,
  replaceAll,
  replaceChild,
  staticNodeList,
} from "./node.ts";
import { after, before, nextElementSibling, previousElementSibling, replaceWith } from "./chardata.ts";
import { assertAttributeLocalName, validateAndExtract } from "./names.ts";
import { styleOf, type CSSStyleDeclaration } from "./style.ts";

const kAttributes = Symbol("attributes");
const kClassList = Symbol("classList");
const kChildren = Symbol("children");
const kDataset = Symbol("dataset");

const syntaxError = (selector: string) => domError("SyntaxError", `"${selector}" is not a valid selector.`);

// ---- ParentNode, shared with Document and DocumentFragment ----

export function childrenOf(node: Node & { [kChildren]?: HTMLCollection }): HTMLCollection {
  return (node[kChildren] ??= collection(node[kState], () => {
    const s = node[kState];
    const ids: number[] = [];
    for (let c = firstOf(s, node[kId]); c !== 0; c = nextOf(s, c)) if (kindOf(s, c) === ELEMENT) ids.push(c);
    return [s, ids];
  }));
}

export function firstElementChild(node: Node): Element | null {
  const s = node[kState];
  for (let c = firstOf(s, node[kId]); c !== 0; c = nextOf(s, c)) if (kindOf(s, c) === ELEMENT) return wrap(s, c) as Element;
  return null;
}

export function lastElementChild(node: Node): Element | null {
  const s = node[kState];
  for (let c = lastOf(s, node[kId]); c !== 0; c = prevOf(s, c)) if (kindOf(s, c) === ELEMENT) return wrap(s, c) as Element;
  return null;
}

export function childElementCount(node: Node): number {
  const s = node[kState];
  let n = 0;
  for (let c = firstOf(s, node[kId]); c !== 0; c = nextOf(s, c)) if (kindOf(s, c) === ELEMENT) n++;
  return n;
}

export function prepend(self: Node, nodes: unknown[]): void {
  const node = nodesToNode(self[kState], nodes);
  preInsert(node, self, wrap(self[kState], firstOf(self[kState], self[kId])));
}

export function append(self: Node, nodes: unknown[]): void {
  preInsert(nodesToNode(self[kState], nodes), self, null);
}

export function replaceChildren(self: Node, nodes: unknown[]): void {
  const node = nodesToNode(self[kState], nodes);
  ensureReplaceAllValidity(node, self);
  replaceAll(node, self);
}

export function querySelector(self: Node, selector: string): Element | null {
  const s = self[kState];
  const r = N.querySelector(s.idx, self[kId], `${selector}`);
  if (r < 0) throw syntaxError(selector);
  return wrap(s, r) as Element | null;
}

export function querySelectorAll(self: Node, selector: string): NodeList {
  const s = self[kState];
  const r = N.querySelectorAll(s.idx, self[kId], `${selector}`);
  if (r === null) throw syntaxError(selector);
  return staticNodeList(s, r);
}

export function getElementsByTagName(self: Node, qualifiedName: string): HTMLCollection {
  qualifiedName = `${qualifiedName}`;
  const lower = asciiLower(qualifiedName);
  const all = qualifiedName === "*";
  const memo = new Map<number, boolean>();
  return collection(self[kState], () => {
    const s = self[kState];
    const root = self[kId];
    const ids: number[] = [];
    for (let n = firstOf(s, root); n !== 0; n = nextPreorder(s, n, root)) {
      if (kindOf(s, n) !== ELEMENT) continue;
      if (all) {
        ids.push(n);
        continue;
      }
      const q = nameOf(s, n);
      let m = memo.get(q);
      if (m === undefined) {
        const info = qinfo(q);
        m = info.qualified === (s.isHtml && info.ns === NS_HTML ? lower : qualifiedName);
        memo.set(q, m);
      }
      if (m) ids.push(n);
    }
    return [s, ids];
  });
}

export function getElementsByTagNameNS(self: Node, namespace: string | null, localName: string): HTMLCollection {
  const ns = namespace === null || namespace === undefined || namespace === "" ? null : `${namespace}`;
  localName = `${localName}`;
  const memo = new Map<number, boolean>();
  return collection(self[kState], () => {
    const s = self[kState];
    const root = self[kId];
    const ids: number[] = [];
    for (let n = firstOf(s, root); n !== 0; n = nextPreorder(s, n, root)) {
      if (kindOf(s, n) !== ELEMENT) continue;
      const q = nameOf(s, n);
      let m = memo.get(q);
      if (m === undefined) {
        const info = qinfo(q);
        m = (ns === "*" || info.ns === ns) && (localName === "*" || info.local === localName);
        memo.set(q, m);
      }
      if (m) ids.push(n);
    }
    return [s, ids];
  });
}

export function getElementsByClassName(self: Node, classNames: string): HTMLCollection {
  classNames = `${classNames}`;
  return collection(self[kState], () => {
    const s = self[kState];
    return [s, Array.from(N.elementsByClass(s.idx, self[kId], classNames))];
  });
}

// ---- Element ----

export class Element extends Node {
  declare [kAttributes]?: NamedNodeMap;
  declare [kClassList]?: DOMTokenList;
  declare [kChildren]?: HTMLCollection;

  get namespaceURI(): string | null {
    return qinfo(nameOf(this[kState], this[kId])).ns;
  }

  get prefix(): string | null {
    return qinfo(nameOf(this[kState], this[kId])).prefix;
  }

  get localName(): string {
    return qinfo(nameOf(this[kState], this[kId])).local;
  }

  get tagName(): string {
    const s = this[kState];
    const q = qinfo(nameOf(s, this[kId]));
    return s.isHtml && q.ns === NS_HTML ? q.upper : q.qualified;
  }

  get id(): string {
    return N.getAttr(this[kState].idx, this[kId], ID) ?? "";
  }

  set id(value: string) {
    setAttr(this, ID, `${value}`);
  }

  get className(): string {
    return N.getAttr(this[kState].idx, this[kId], CLASS) ?? "";
  }

  set className(value: string) {
    setAttr(this, CLASS, `${value}`);
  }

  get slot(): string {
    return N.getAttr(this[kState].idx, this[kId], atomOf("slot")) ?? "";
  }

  set slot(value: string) {
    setAttr(this, atomOf("slot"), `${value}`);
  }

  get classList(): DOMTokenList {
    return (this[kClassList] ??= new DOMTokenList(INTERNAL, this, CLASS));
  }

  set classList(value: string) {
    this.classList.value = value;
  }

  hasAttributes(): boolean {
    return N.attrCount(this[kState].idx, this[kId]) > 0;
  }

  get attributes(): NamedNodeMap {
    return (this[kAttributes] ??= createNamedNodeMap(this));
  }

  getAttributeNames(): string[] {
    return N.attrNames(this[kState].idx, this[kId]).map((q) => qinfo(q).qualified);
  }

  getAttribute(qualifiedName: string): string | null {
    needArgs(arguments.length, 1, "Element.getAttribute");
    return N.getAttr(this[kState].idx, this[kId], nameAtom(this, qualifiedName));
  }

  getAttributeNS(namespace: string | null, localName: string): string | null {
    needArgs(arguments.length, 2, "Element.getAttributeNS");
    return N.getAttrNs(this[kState].idx, this[kId], nsAtom(namespace), atomOf(`${localName}`));
  }

  setAttribute(qualifiedName: string, value: string): void {
    needArgs(arguments.length, 2, "Element.setAttribute");
    qualifiedName = `${qualifiedName}`;
    assertAttributeLocalName(qualifiedName);
    setAttr(this, nameAtom(this, qualifiedName), `${value}`);
  }

  setAttributeNS(namespace: string | null, qualifiedName: string, value: string): void {
    needArgs(arguments.length, 3, "Element.setAttributeNS");
    const [ns, prefix, local] = validateAndExtract(namespace, `${qualifiedName}`, "attribute");
    const s = this[kState];
    N.setAttrNs(s.idx, this[kId], qnameId(ns, prefix, local), `${value}`);
    s.version++;
  }

  removeAttribute(qualifiedName: string): void {
    needArgs(arguments.length, 1, "Element.removeAttribute");
    const s = this[kState];
    const i = N.attrIndex(s.idx, this[kId], nameAtom(this, qualifiedName));
    if (i >= 0) removeAttrAt(this, i);
  }

  removeAttributeNS(namespace: string | null, localName: string): void {
    needArgs(arguments.length, 2, "Element.removeAttributeNS");
    const s = this[kState];
    const i = N.attrIndexNs(s.idx, this[kId], nsAtom(namespace), atomOf(`${localName}`));
    if (i >= 0) removeAttrAt(this, i);
  }

  toggleAttribute(qualifiedName: string, force?: boolean): boolean {
    needArgs(arguments.length, 1, "Element.toggleAttribute");
    qualifiedName = `${qualifiedName}`;
    assertAttributeLocalName(qualifiedName);
    const s = this[kState];
    const atom = nameAtom(this, qualifiedName);
    const i = N.attrIndex(s.idx, this[kId], atom);
    if (i < 0) {
      if (force === undefined || force) {
        setAttr(this, atom, "");
        return true;
      }
      return false;
    }
    if (force === undefined || !force) {
      removeAttrAt(this, i);
      return false;
    }
    return true;
  }

  hasAttribute(qualifiedName: string): boolean {
    needArgs(arguments.length, 1, "Element.hasAttribute");
    return N.attrIndex(this[kState].idx, this[kId], nameAtom(this, qualifiedName)) >= 0;
  }

  hasAttributeNS(namespace: string | null, localName: string): boolean {
    needArgs(arguments.length, 2, "Element.hasAttributeNS");
    return N.attrIndexNs(this[kState].idx, this[kId], nsAtom(namespace), atomOf(`${localName}`)) >= 0;
  }

  getAttributeNode(qualifiedName: string): Attr | null {
    needArgs(arguments.length, 1, "Element.getAttributeNode");
    const s = this[kState];
    const i = N.attrIndex(s.idx, this[kId], nameAtom(this, qualifiedName));
    return i < 0 ? null : (wrap(s, N.attrNode(s.idx, this[kId], i)) as Attr);
  }

  getAttributeNodeNS(namespace: string | null, localName: string): Attr | null {
    needArgs(arguments.length, 2, "Element.getAttributeNodeNS");
    const s = this[kState];
    const i = N.attrIndexNs(s.idx, this[kId], nsAtom(namespace), atomOf(`${localName}`));
    return i < 0 ? null : (wrap(s, N.attrNode(s.idx, this[kId], i)) as Attr);
  }

  setAttributeNode(attr: Attr): Attr | null {
    needArgs(arguments.length, 1, "Element.setAttributeNode");
    if (!(attr instanceof Attr)) throw new TypeError("Element.setAttributeNode: argument is not an Attr.");
    const s = this[kState];
    const id = this[kId];
    const owner = extraOf(attr[kState], attr[kId]);
    if (owner !== 0 && (attr[kState] !== s || owner !== id)) throw domError("InUseAttributeError", "The attribute is in use by another element.");
    if (owner === id && attr[kState] === s) return attr;
    if (attr[kState] !== s) adoptInto(attr, s);
    const q = qinfo(nameOf(s, attr[kId]));
    const i = N.attrIndexNs(s.idx, id, atomOf(q.ns ?? ""), atomOf(q.local));
    const old = i < 0 ? null : (wrap(s, N.attrNode(s.idx, id, i)) as Attr);
    N.attachAttrNode(s.idx, id, attr[kId], i);
    s.version++;
    return old;
  }

  setAttributeNodeNS(attr: Attr): Attr | null {
    needArgs(arguments.length, 1, "Element.setAttributeNodeNS");
    return this.setAttributeNode(attr);
  }

  removeAttributeNode(attr: Attr): Attr {
    needArgs(arguments.length, 1, "Element.removeAttributeNode");
    if (!(attr instanceof Attr)) throw new TypeError("Element.removeAttributeNode: argument is not an Attr.");
    const s = this[kState];
    const i = attr[kState] === s ? N.attrNodeIndex(s.idx, this[kId], attr[kId]) : -1;
    if (i < 0) throw domError("NotFoundError", "The attribute is not on this element.");
    removeAttrAt(this, i);
    return attr;
  }

  closest(selectors: string): Element | null {
    needArgs(arguments.length, 1, "Element.closest");
    const s = this[kState];
    const r = N.closest(s.idx, this[kId], `${selectors}`);
    if (r < 0) throw syntaxError(selectors);
    return wrap(s, r) as Element | null;
  }

  matches(selectors: string): boolean {
    needArgs(arguments.length, 1, "Element.matches");
    const r = N.matches(this[kState].idx, this[kId], `${selectors}`);
    if (r < 0) throw syntaxError(selectors);
    return r === 1;
  }

  webkitMatchesSelector(selectors: string): boolean {
    needArgs(arguments.length, 1, "Element.webkitMatchesSelector");
    return this.matches(selectors);
  }

  getElementsByTagName(qualifiedName: string): HTMLCollection {
    needArgs(arguments.length, 1, "Element.getElementsByTagName");
    return getElementsByTagName(this, qualifiedName);
  }

  getElementsByTagNameNS(namespace: string | null, localName: string): HTMLCollection {
    needArgs(arguments.length, 2, "Element.getElementsByTagNameNS");
    return getElementsByTagNameNS(this, namespace, localName);
  }

  getElementsByClassName(classNames: string): HTMLCollection {
    needArgs(arguments.length, 1, "Element.getElementsByClassName");
    return getElementsByClassName(this, classNames);
  }

  insertAdjacentElement(where: string, element: Element): Element | null {
    needArgs(arguments.length, 2, "Element.insertAdjacentElement");
    if (!(element instanceof Element)) throw new TypeError("Element.insertAdjacentElement: argument is not an Element.");
    return insertAdjacent(this, `${where}`, element) as Element | null;
  }

  insertAdjacentText(where: string, data: string): void {
    needArgs(arguments.length, 2, "Element.insertAdjacentText");
    const s = this[kState];
    insertAdjacent(this, `${where}`, wrap(s, N.createText(s.idx, 3, `${data}`))!);
  }

  insertAdjacentHTML(position: string, text: string): void {
    needArgs(arguments.length, 2, "Element.insertAdjacentHTML");
    const s = this[kState];
    const where = asciiLower(`${position}`);
    let context: Node | null;
    if (where === "beforebegin" || where === "afterend") {
      context = this.parentNode;
      if (context === null || kindOf(s, context[kId]) === DOCUMENT) throw domError("NoModificationAllowedError", "This element has no parent element.");
    } else if (where === "afterbegin" || where === "beforeend") {
      context = this;
    } else {
      throw domError("SyntaxError", `"${position}" is not a valid position.`);
    }
    const fragment = parseFragment(fragmentContext(context), `${text}`);
    insertAdjacent(this, where, fragment);
  }

  get innerHTML(): string {
    return serializeInner(this);
  }

  set innerHTML(markup: string) {
    const fragment = parseFragment(this, markup === null ? "" : `${markup}`);
    const s = this[kState];
    const content = isTemplate(this) ? wrap(s, N.ensureTemplateContent(s.idx, this[kId]))! : this;
    replaceAll(fragment, content);
  }

  get outerHTML(): string {
    const s = this[kState];
    if (s.isHtml) return N.serializeHtml(s.idx, this[kId], true);
    const xml = N.serializeXml(s.idx, this[kId], true, false);
    if (xml === null) throw domError("InvalidStateError", "The node cannot be serialized as well-formed XML.");
    return xml;
  }

  set outerHTML(markup: string) {
    const s = this[kState];
    const parent = this.parentNode;
    if (parent === null) return;
    if (kindOf(s, parent[kId]) === DOCUMENT) throw domError("NoModificationAllowedError", "The document element's outerHTML cannot be set.");
    const fragment = parseFragment(fragmentContext(parent), markup === null ? "" : `${markup}`);
    replaceChild(this, fragment, parent);
  }

  // ParentNode
  get children(): HTMLCollection {
    return childrenOf(this);
  }

  get firstElementChild(): Element | null {
    return firstElementChild(this);
  }

  get lastElementChild(): Element | null {
    return lastElementChild(this);
  }

  get childElementCount(): number {
    return childElementCount(this);
  }

  prepend(...nodes: (Node | string)[]): void {
    prepend(this, nodes);
  }

  append(...nodes: (Node | string)[]): void {
    append(this, nodes);
  }

  replaceChildren(...nodes: (Node | string)[]): void {
    replaceChildren(this, nodes);
  }

  querySelector(selectors: string): Element | null {
    needArgs(arguments.length, 1, "Element.querySelector");
    return querySelector(this, selectors);
  }

  querySelectorAll(selectors: string): NodeList {
    needArgs(arguments.length, 1, "Element.querySelectorAll");
    return querySelectorAll(this, selectors);
  }

  // ChildNode
  get previousElementSibling(): Element | null {
    return previousElementSibling(this) as Element | null;
  }

  get nextElementSibling(): Element | null {
    return nextElementSibling(this) as Element | null;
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

// Names that `with (element)` must not resolve to these methods.
for (const [C, names] of [[Element, ["slot", "before", "after", "replaceWith", "remove", "prepend", "append", "replaceChildren"]]] as const) {
  Object.defineProperty(C.prototype, Symbol.unscopables, {
    value: Object.assign(Object.create(null), Object.fromEntries(names.map((n) => [n, true]))),
    configurable: true,
  });
}

const ID = atomOf("id");
const CLASS = atomOf("class");

/** The atom an attribute name is looked up by: lowercased for HTML elements in HTML documents. */
function nameAtom(el: Element, qualifiedName: string): number {
  const s = el[kState];
  qualifiedName = `${qualifiedName}`;
  return atomOf(s.isHtml && qinfo(nameOf(s, el[kId])).ns === NS_HTML ? asciiLower(qualifiedName) : qualifiedName);
}

function nsAtom(namespace: string | null): number {
  return namespace === null || namespace === undefined ? 0 : atomOf(`${namespace}`);
}

function setAttr(el: Element, qualified: number, value: string): void {
  const s = el[kState];
  N.setAttr(s.idx, el[kId], qualified, value);
  s.version++;
}

function removeAttrAt(el: Element, i: number): void {
  const s = el[kState];
  N.removeAttr(s.idx, el[kId], i);
  s.version++;
}

function isTemplate(el: Node): boolean {
  const q = qinfo(nameOf(el[kState], el[kId]));
  return q.ns === NS_HTML && q.local === "template";
}

/** The element a fragment is parsed in the context of: non-elements and <html> become a <body>. */
function fragmentContext(context: Node): Element {
  const s = context[kState];
  if (kindOf(s, context[kId]) === ELEMENT) {
    const q = qinfo(nameOf(s, context[kId]));
    if (!(s.isHtml && q.ns === NS_HTML && q.local === "html")) return context as Element;
  }
  return wrap(s, N.createElement(s.idx, qnameId(NS_HTML, null, "body"))) as Element;
}

/** The fragment parsing algorithm: HTML or XML according to the context's document. */
export function parseFragment(context: Element, markup: string): Node {
  const s = context[kState];
  if (s.isHtml) return wrap(s, N.parseHtmlFragment(s.idx, context[kId], markup))!;
  const r = N.parseXmlFragment(s.idx, context[kId], markup);
  if (typeof r !== "number") throw domError("SyntaxError", `The markup is not well-formed XML: ${r.message}`);
  return wrap(s, r)!;
}

export function serializeInner(node: Node): string {
  const s = node[kState];
  if (s.isHtml) return N.serializeHtml(s.idx, node[kId], false);
  const xml = N.serializeXml(s.idx, node[kId], true, true);
  if (xml === null) throw domError("InvalidStateError", "The node cannot be serialized as well-formed XML.");
  return xml;
}

function insertAdjacent(el: Element, where: string, node: Node): Node | null {
  const s = el[kState];
  switch (asciiLower(where)) {
    case "beforebegin": {
      const parent = el.parentNode;
      return parent === null ? null : preInsert(node, parent, el);
    }
    case "afterbegin":
      return preInsert(node, el, wrap(s, firstOf(s, el[kId])));
    case "beforeend":
      return preInsert(node, el, null);
    case "afterend": {
      const parent = el.parentNode;
      return parent === null ? null : preInsert(node, parent, wrap(s, nextOf(s, el[kId])));
    }
    default:
      throw domError("SyntaxError", `"${where}" is not a valid position.`);
  }
}

// ---- Attr ----

export class Attr extends Node {
  get namespaceURI(): string | null {
    return qinfo(nameOf(this[kState], this[kId])).ns;
  }

  get prefix(): string | null {
    return qinfo(nameOf(this[kState], this[kId])).prefix;
  }

  get localName(): string {
    return qinfo(nameOf(this[kState], this[kId])).local;
  }

  get name(): string {
    return qinfo(nameOf(this[kState], this[kId])).qualified;
  }

  get value(): string {
    return N.attrNodeValue(this[kState].idx, this[kId]);
  }

  set value(value: string) {
    const s = this[kState];
    N.setAttrNodeValue(s.idx, this[kId], `${value}`);
    s.version++;
  }

  get ownerElement(): Element | null {
    const s = this[kState];
    return wrap(s, extraOf(s, this[kId])) as Element | null;
  }

  get specified(): boolean {
    return true;
  }
}

// ---- NamedNodeMap ----

export class NamedNodeMap {
  declare [kAttributes]: Element;
  [index: number]: Attr;

  constructor(tok?: symbol, el?: Element) {
    if (tok !== INTERNAL) throw new TypeError("Illegal constructor");
    this[kAttributes] = el!;
  }

  get length(): number {
    const el = this[kAttributes];
    return N.attrCount(el[kState].idx, el[kId]);
  }

  item(index: number): Attr | null {
    needArgs(arguments.length, 1, "NamedNodeMap.item");
    const el = this[kAttributes];
    const s = el[kState];
    const i = index >>> 0;
    return i < N.attrCount(s.idx, el[kId]) ? (wrap(s, N.attrNode(s.idx, el[kId], i)) as Attr) : null;
  }

  getNamedItem(qualifiedName: string): Attr | null {
    needArgs(arguments.length, 1, "NamedNodeMap.getNamedItem");
    return this[kAttributes].getAttributeNode(qualifiedName);
  }

  getNamedItemNS(namespace: string | null, localName: string): Attr | null {
    needArgs(arguments.length, 2, "NamedNodeMap.getNamedItemNS");
    return this[kAttributes].getAttributeNodeNS(namespace, localName);
  }

  setNamedItem(attr: Attr): Attr | null {
    needArgs(arguments.length, 1, "NamedNodeMap.setNamedItem");
    return this[kAttributes].setAttributeNode(attr);
  }

  setNamedItemNS(attr: Attr): Attr | null {
    needArgs(arguments.length, 1, "NamedNodeMap.setNamedItemNS");
    return this[kAttributes].setAttributeNode(attr);
  }

  removeNamedItem(qualifiedName: string): Attr {
    needArgs(arguments.length, 1, "NamedNodeMap.removeNamedItem");
    const attr = this[kAttributes].getAttributeNode(qualifiedName);
    if (attr === null) throw domError("NotFoundError", `No attribute named "${qualifiedName}".`);
    return this[kAttributes].removeAttributeNode(attr);
  }

  removeNamedItemNS(namespace: string | null, localName: string): Attr {
    needArgs(arguments.length, 2, "NamedNodeMap.removeNamedItemNS");
    const attr = this[kAttributes].getAttributeNodeNS(namespace, localName);
    if (attr === null) throw domError("NotFoundError", `No attribute named "${localName}".`);
    return this[kAttributes].removeAttributeNode(attr);
  }

  declare [Symbol.iterator]: () => IterableIterator<Attr>;
}
useArrayIteration(NamedNodeMap.prototype, false);

const isIndex = (p: string) => /^(0|[1-9]\d*)$/.test(p);

/** Qualified names exposed as named properties: in HTML documents, HTML elements hide names with uppercase letters. */
function supportedNames(el: Element): string[] {
  const s = el[kState];
  const names = [...new Set(el.getAttributeNames())];
  if (s.isHtml && qinfo(nameOf(s, el[kId])).ns === NS_HTML) return names.filter((n) => n === asciiLower(n));
  return names;
}

// Attributes are reachable by index and by name (`el.attributes.href`), so this one collection is a proxy.
function createNamedNodeMap(el: Element): NamedNodeMap {
  return new Proxy(new NamedNodeMap(INTERNAL, el), {
    get(target, prop, receiver) {
      if (typeof prop === "string") {
        if (isIndex(prop)) return target.item(Number(prop)) ?? undefined;
        if (!(prop in target) && supportedNames(el).includes(prop)) return target.getNamedItem(prop) ?? undefined;
      }
      return Reflect.get(target, prop, receiver);
    },
    has(target, prop) {
      if (typeof prop === "string" && ((isIndex(prop) && Number(prop) < target.length) || supportedNames(el).includes(prop))) return true;
      return Reflect.has(target, prop);
    },
    ownKeys(target) {
      const keys: (string | symbol)[] = [];
      for (let i = 0; i < target.length; i++) keys.push(String(i));
      for (const n of supportedNames(el)) if (!keys.includes(n)) keys.push(n);
      return keys.concat(Reflect.ownKeys(target).filter((k) => !keys.includes(k)));
    },
    getOwnPropertyDescriptor(target, prop) {
      if (typeof prop === "string") {
        if (isIndex(prop)) {
          const item = target.item(Number(prop));
          return item === null ? undefined : { value: item, writable: false, enumerable: true, configurable: true };
        }
        if (!Reflect.has(target, prop) && supportedNames(el).includes(prop)) {
          return { value: target.getNamedItem(prop), writable: false, enumerable: false, configurable: true };
        }
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
    defineProperty(target, prop, desc) {
      if (typeof prop === "string" && (isIndex(prop) || (!Reflect.has(target, prop) && supportedNames(el).includes(prop)))) return false;
      return Reflect.defineProperty(target, prop, desc);
    },
    deleteProperty(target, prop) {
      if (typeof prop === "string" && ((isIndex(prop) && Number(prop) < target.length) || (!Reflect.has(target, prop) && supportedNames(el).includes(prop))))
        return false;
      return Reflect.deleteProperty(target, prop);
    },
  });
}

// ---- HTMLCollection ----

const kColl = Symbol("collection");
type Snapshot = [DocState, number[]];

export class HTMLCollection {
  declare [kColl]: { s: DocState; version: number; compute: () => Snapshot; ids: number[] };
  [index: number]: Element;

  constructor(tok?: symbol, s?: DocState, compute?: () => Snapshot) {
    if (tok !== INTERNAL) throw new TypeError("Illegal constructor");
    this[kColl] = { s: s!, version: -1, compute: compute!, ids: [] };
  }

  get length(): number {
    return collectionIds(this).length;
  }

  item(index: number): Element | null {
    needArgs(arguments.length, 1, "HTMLCollection.item");
    const ids = collectionIds(this);
    const i = index >>> 0;
    return i < ids.length ? (wrap(this[kColl].s, ids[i]!) as Element) : null;
  }

  namedItem(name: string): Element | null {
    needArgs(arguments.length, 1, "HTMLCollection.namedItem");
    name = `${name}`;
    if (name === "") return null;
    const c = this[kColl];
    const NAME = atomOf("name");
    for (const id of collectionIds(this)) {
      if (N.getAttr(c.s.idx, id, ID) === name) return wrap(c.s, id) as Element;
      if (qinfo(nameOf(c.s, id)).ns === NS_HTML && N.getAttr(c.s.idx, id, NAME) === name) return wrap(c.s, id) as Element;
    }
    return null;
  }

  /** Supported property names: ids, and `name` attributes of HTML elements, in tree order. */
  [kNames](): string[] {
    const c = this[kColl];
    const NAME = atomOf("name");
    const names: string[] = [];
    for (const id of collectionIds(this)) {
      const elementId = N.getAttr(c.s.idx, id, ID);
      if (elementId !== null && elementId !== "" && !names.includes(elementId)) names.push(elementId);
      if (qinfo(nameOf(c.s, id)).ns !== NS_HTML) continue;
      const name = N.getAttr(c.s.idx, id, NAME);
      if (name !== null && name !== "" && !names.includes(name)) names.push(name);
    }
    return names;
  }

  declare [Symbol.iterator]: () => IterableIterator<Element>;
}
useArrayIteration(HTMLCollection.prototype, false);

function collection(s: DocState, compute: () => Snapshot): HTMLCollection {
  return liveProxy(new HTMLCollection(INTERNAL, s, compute));
}

function collectionIds(list: HTMLCollection): number[] {
  const c = list[kColl];
  if (c.version !== c.s.version) {
    const [s, ids] = c.compute();
    c.s = s;
    c.ids = ids;
    c.version = s.version;
  }
  return c.ids;
}

// ---- DOMTokenList ----

const kTokens = Symbol("tokens");

export class DOMTokenList {
  declare [kTokens]: { el: Element; attr: number; raw: string | null; tokens: string[] };
  [index: number]: string;

  constructor(tok?: symbol, el?: Element, attr?: number) {
    if (tok !== INTERNAL) throw new TypeError("Illegal constructor");
    this[kTokens] = { el: el!, attr: attr!, raw: null, tokens: [] };
  }

  get length(): number {
    return tokensOf(this).length;
  }

  item(index: number): string | null {
    needArgs(arguments.length, 1, "DOMTokenList.item");
    const tokens = tokensOf(this);
    const i = index >>> 0;
    return i < tokens.length ? tokens[i]! : null;
  }

  contains(token: string): boolean {
    needArgs(arguments.length, 1, "DOMTokenList.contains");
    return tokensOf(this).includes(`${token}`);
  }

  add(...tokens: string[]): void {
    const list = tokens.map(validToken);
    const set = tokensOf(this).slice();
    for (const t of list) if (!set.includes(t)) set.push(t);
    updateTokens(this, set);
  }

  remove(...tokens: string[]): void {
    const list = tokens.map(validToken);
    updateTokens(
      this,
      tokensOf(this).filter((t) => !list.includes(t)),
    );
  }

  toggle(token: string, force?: boolean): boolean {
    needArgs(arguments.length, 1, "DOMTokenList.toggle");
    token = validToken(token);
    const set = tokensOf(this).slice();
    const i = set.indexOf(token);
    if (i >= 0) {
      if (force === undefined || !force) {
        set.splice(i, 1);
        updateTokens(this, set);
        return false;
      }
      return true;
    }
    if (force === undefined || force) {
      set.push(token);
      updateTokens(this, set);
      return true;
    }
    return false;
  }

  replace(token: string, newToken: string): boolean {
    needArgs(arguments.length, 2, "DOMTokenList.replace");
    token = `${token}`;
    newToken = `${newToken}`;
    if (token === "" || newToken === "") throw domError("SyntaxError", "The token must not be empty.");
    validToken(token);
    validToken(newToken);
    const set = tokensOf(this).slice();
    const i = set.indexOf(token);
    if (i < 0) return false;
    const j = set.indexOf(newToken);
    if (j >= 0 && j !== i) {
      // The replacement is already present: keep whichever comes first.
      set[Math.min(i, j)] = newToken;
      set.splice(Math.max(i, j), 1);
    } else {
      set[i] = newToken;
    }
    updateTokens(this, set);
    return true;
  }

  supports(_token: string): boolean {
    throw new TypeError("DOMTokenList has no supported tokens.");
  }

  get value(): string {
    const t = this[kTokens];
    return N.getAttr(t.el[kState].idx, t.el[kId], t.attr) ?? "";
  }

  set value(value: string) {
    const t = this[kTokens];
    setAttr(t.el, t.attr, `${value}`);
  }

  toString(): string {
    return this.value;
  }

  declare keys: () => IterableIterator<number>;
  declare values: () => IterableIterator<string>;
  declare entries: () => IterableIterator<[number, string]>;
  declare forEach: (callback: (value: string, index: number, list: DOMTokenList) => void, thisArg?: unknown) => void;
  declare [Symbol.iterator]: () => IterableIterator<string>;
}
useArrayIteration(DOMTokenList.prototype, true);
liveListProtos.push(DOMTokenList.prototype);

function validToken(token: string): string {
  token = `${token}`;
  if (token === "") throw domError("SyntaxError", "The token must not be empty.");
  if (/[\t\n\f\r ]/.test(token)) throw domError("InvalidCharacterError", "The token must not contain whitespace.");
  return token;
}

function tokensOf(list: DOMTokenList): string[] {
  const t = list[kTokens];
  const raw = N.getAttr(t.el[kState].idx, t.el[kId], t.attr);
  if (raw !== t.raw) {
    t.raw = raw;
    t.tokens = raw === null ? [] : [...new Set(raw.split(/[\t\n\f\r ]+/).filter((x) => x !== ""))];
  }
  ensureIndexGetters(liveListProtos, t.tokens.length);
  return t.tokens;
}

function updateTokens(list: DOMTokenList, tokens: string[]): void {
  const t = list[kTokens];
  if (tokens.length === 0 && N.getAttr(t.el[kState].idx, t.el[kId], t.attr) === null) return;
  setAttr(t.el, t.attr, tokens.join(" "));
}

// ---- dataset ----

function datasetOf(el: Element & { [kDataset]?: Record<string, string> }): Record<string, string> {
  const toAttr = (prop: string) => `data-${prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
  const toProp = (attr: string) => attr.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
  const names = () => el.getAttributeNames().filter((n) => n.startsWith("data-") && !/[A-Z]/.test(n.slice(5)));
  return (el[kDataset] ??= new Proxy(Object.create(null) as Record<string, string>, {
    get(_t, prop) {
      if (typeof prop !== "string") return undefined;
      return el.getAttribute(toAttr(prop)) ?? undefined;
    },
    set(_t, prop, value) {
      if (typeof prop !== "string") return false;
      if (/-[a-z]/.test(prop)) throw domError("SyntaxError", `"${prop}" is not a valid dataset property name.`);
      el.setAttribute(toAttr(prop), `${value}`);
      return true;
    },
    has(_t, prop) {
      return typeof prop === "string" && el.hasAttribute(toAttr(prop));
    },
    deleteProperty(_t, prop) {
      if (typeof prop === "string") el.removeAttribute(toAttr(prop));
      return true;
    },
    ownKeys() {
      return names().map(toProp);
    },
    getOwnPropertyDescriptor(_t, prop) {
      if (typeof prop !== "string") return undefined;
      const value = el.getAttribute(toAttr(prop));
      return value === null ? undefined : { value, writable: true, enumerable: true, configurable: true };
    },
  }));
}

// ---- HTML and SVG element interfaces ----

/** Reflects a string content attribute as an IDL attribute. */
function reflect(C: { prototype: object }, prop: string, attr = prop.toLowerCase()): void {
  Object.defineProperty(C.prototype, prop, {
    get(this: Element) {
      return this.getAttribute(attr) ?? "";
    },
    set(this: Element, value: string) {
      this.setAttribute(attr, `${value}`);
    },
    enumerable: true,
    configurable: true,
  });
}

/** Reflects a URL content attribute: read back resolved against the document base URL when it parses. */
function reflectURL(C: { prototype: object }, prop: string, attr = prop.toLowerCase()): void {
  Object.defineProperty(C.prototype, prop, {
    get(this: Element) {
      const value = this.getAttribute(attr);
      if (value === null) return "";
      try {
        return new URL(value, this.baseURI).href;
      } catch {
        return value;
      }
    },
    set(this: Element, value: string) {
      this.setAttribute(attr, `${value}`);
    },
    enumerable: true,
    configurable: true,
  });
}

export class HTMLElement extends Element {
  declare title: string;
  declare lang: string;
  declare dir: string;

  get dataset(): Record<string, string> {
    return datasetOf(this);
  }

  get style(): CSSStyleDeclaration {
    return styleOf(this);
  }

  set style(value: string) {
    this.setAttribute("style", `${value}`);
  }

  get hidden(): boolean {
    return this.hasAttribute("hidden");
  }

  set hidden(value: boolean) {
    this.toggleAttribute("hidden", !!value);
  }

  get innerText(): string {
    return this.textContent ?? "";
  }

  set innerText(value: string) {
    this.textContent = value;
  }
}
for (const p of ["title", "lang", "dir"]) reflect(HTMLElement, p);

export class HTMLUnknownElement extends HTMLElement {}

export class HTMLTemplateElement extends HTMLElement {
  get content(): Node {
    const s = this[kState];
    return wrap(s, N.ensureTemplateContent(s.idx, this[kId]))!;
  }
}

export class HTMLMediaElement extends HTMLElement {}

/** Interface name (without the HTML...Element wrapping) for each tag that has its own interface. */
const HTML_INTERFACES: Record<string, string> = {
  a: "Anchor",
  area: "Area",
  audio: "Audio",
  base: "Base",
  blockquote: "Quote",
  q: "Quote",
  body: "Body",
  br: "BR",
  button: "Button",
  canvas: "Canvas",
  caption: "TableCaption",
  col: "TableCol",
  colgroup: "TableCol",
  data: "Data",
  datalist: "DataList",
  del: "Mod",
  ins: "Mod",
  details: "Details",
  dialog: "Dialog",
  dir: "Directory",
  div: "Div",
  dl: "DList",
  embed: "Embed",
  fieldset: "FieldSet",
  font: "Font",
  form: "Form",
  frame: "Frame",
  frameset: "FrameSet",
  h1: "Heading",
  h2: "Heading",
  h3: "Heading",
  h4: "Heading",
  h5: "Heading",
  h6: "Heading",
  head: "Head",
  hr: "HR",
  html: "Html",
  iframe: "IFrame",
  img: "Image",
  input: "Input",
  label: "Label",
  legend: "Legend",
  li: "LI",
  link: "Link",
  map: "Map",
  marquee: "Marquee",
  menu: "Menu",
  meta: "Meta",
  meter: "Meter",
  object: "Object",
  ol: "OList",
  optgroup: "OptGroup",
  option: "Option",
  output: "Output",
  p: "Paragraph",
  param: "Param",
  picture: "Picture",
  pre: "Pre",
  listing: "Pre",
  xmp: "Pre",
  progress: "Progress",
  script: "Script",
  select: "Select",
  slot: "Slot",
  source: "Source",
  span: "Span",
  style: "Style",
  table: "Table",
  tbody: "TableSection",
  tfoot: "TableSection",
  thead: "TableSection",
  td: "TableCell",
  th: "TableCell",
  textarea: "TextArea",
  time: "Time",
  title: "Title",
  tr: "TableRow",
  track: "Track",
  ul: "UList",
  video: "Video",
};
const HTML_PLAIN = new Set(
  "abbr address article aside b bdi bdo cite code dd dfn dt em figcaption figure footer header hgroup i kbd main mark nav noscript rp rt ruby s samp search section small strong sub summary sup u var wbr acronym basefont big center nobr noembed noframes plaintext rb rtc strike tt".split(
    " ",
  ),
);

const URL_ATTRIBUTES = new Set(["href", "src", "action", "cite", "data"]);

type ElementClass = typeof Element;
/** Every HTML element interface by name, e.g. `HTMLDivElement`. */
export const htmlInterfaces: Record<string, ElementClass> = { HTMLElement, HTMLUnknownElement, HTMLTemplateElement, HTMLMediaElement };
const htmlByTag: Record<string, ElementClass> = { template: HTMLTemplateElement };

function defineInterface(name: string, base: ElementClass): ElementClass {
  const C = { [name]: class extends base {} }[name]!;
  Object.defineProperty(C.prototype, Symbol.toStringTag, { value: name, configurable: true });
  return C;
}

for (const [tag, short] of Object.entries(HTML_INTERFACES)) {
  const name = `HTML${short}Element`;
  htmlByTag[tag] = htmlInterfaces[name] ??= defineInterface(name, short === "Audio" || short === "Video" ? HTMLMediaElement : HTMLElement);
}
for (const [name, attrs] of Object.entries({
  HTMLAnchorElement: ["href", "target", "rel", "download", "hreflang", "type", "name"],
  HTMLAreaElement: ["href", "target", "rel", "alt", "coords", "shape"],
  HTMLBaseElement: ["href", "target"],
  HTMLLinkElement: ["href", "rel", "media", "hreflang", "type"],
  HTMLImageElement: ["src", "alt", "srcset", "sizes", "useMap", "name"],
  HTMLScriptElement: ["src", "type", "charset"],
  HTMLSourceElement: ["src", "type", "srcset", "sizes", "media"],
  HTMLIFrameElement: ["src", "srcdoc", "name"],
  HTMLEmbedElement: ["src", "type"],
  HTMLInputElement: ["name", "type", "placeholder", "alt", "src", "accept", "pattern", "min", "max", "step"],
  HTMLButtonElement: ["name", "type", "value"],
  HTMLSelectElement: ["name"],
  HTMLTextAreaElement: ["name", "placeholder"],
  HTMLFormElement: ["action", "method", "name", "target", "enctype"],
  HTMLLabelElement: ["htmlFor"],
  HTMLMetaElement: ["name", "content", "httpEquiv", "media"],
  HTMLOptionElement: ["label"],
  HTMLStyleElement: ["media", "type"],
  HTMLTableCellElement: ["headers", "scope", "abbr"],
  HTMLTimeElement: ["dateTime"],
  HTMLDataElement: ["value"],
  HTMLQuoteElement: ["cite"],
  HTMLModElement: ["cite", "dateTime"],
  HTMLObjectElement: ["data", "type", "name"],
  HTMLMapElement: ["name"],
  HTMLSlotElement: ["name"],
  HTMLTrackElement: ["src", "kind", "srclang", "label"],
} as Record<string, string[]>)) {
  for (const prop of attrs) {
    const attr = prop === "htmlFor" ? "for" : prop === "httpEquiv" ? "http-equiv" : prop.toLowerCase();
    if (URL_ATTRIBUTES.has(prop)) reflectURL(htmlInterfaces[name]!, prop, attr);
    else reflect(htmlInterfaces[name]!, prop, attr);
  }
}

export class SVGAnimatedString {
  #el: Element;
  #attr: string;

  constructor(tok?: symbol, el?: Element, attr?: string) {
    if (tok !== INTERNAL) throw new TypeError("Illegal constructor");
    this.#el = el!;
    this.#attr = attr!;
  }

  get baseVal(): string {
    return this.#el.getAttribute(this.#attr) ?? "";
  }

  set baseVal(value: string) {
    this.#el.setAttribute(this.#attr, `${value}`);
  }

  get animVal(): string {
    return this.baseVal;
  }

  toString(): string {
    return this.baseVal;
  }
}

const kSvgClass = Symbol("svgClassName");

export class SVGElement extends Element {
  declare [kSvgClass]?: SVGAnimatedString;

  get dataset(): Record<string, string> {
    return datasetOf(this);
  }

  get style(): CSSStyleDeclaration {
    return styleOf(this);
  }

  set style(value: string) {
    this.setAttribute("style", `${value}`);
  }

  get ownerSVGElement(): SVGElement | null {
    const s = this[kState];
    for (let p = parentOf(s, this[kId]); p !== 0 && kindOf(s, p) === ELEMENT; p = parentOf(s, p)) {
      const q = qinfo(nameOf(s, p));
      if (q.ns === NS_SVG && q.local === "svg") return wrap(s, p) as SVGElement;
    }
    return null;
  }

  get viewportElement(): SVGElement | null {
    return this.ownerSVGElement;
  }
}

// In SVG `className` is an animated string, as in browsers; use `classList` or the class attribute to edit.
// Defined on the prototype because its type differs from Element.className.
Object.defineProperty(SVGElement.prototype, "className", {
  get(this: SVGElement): SVGAnimatedString {
    return (this[kSvgClass] ??= new SVGAnimatedString(INTERNAL, this, "class"));
  },
  set(this: SVGElement, value: string) {
    this.setAttribute("class", `${value}`);
  },
  enumerable: true,
  configurable: true,
});

export class SVGGraphicsElement extends SVGElement {}
export class SVGGeometryElement extends SVGGraphicsElement {}

const SVG_INTERFACES: Record<string, [string, ElementClass]> = {
  svg: ["SVGSVGElement", SVGGraphicsElement],
  g: ["SVGGElement", SVGGraphicsElement],
  defs: ["SVGDefsElement", SVGGraphicsElement],
  use: ["SVGUseElement", SVGGraphicsElement],
  image: ["SVGImageElement", SVGGraphicsElement],
  switch: ["SVGSwitchElement", SVGGraphicsElement],
  a: ["SVGAElement", SVGGraphicsElement],
  foreignObject: ["SVGForeignObjectElement", SVGGraphicsElement],
  text: ["SVGTextElement", SVGGraphicsElement],
  tspan: ["SVGTSpanElement", SVGGraphicsElement],
  textPath: ["SVGTextPathElement", SVGGraphicsElement],
  path: ["SVGPathElement", SVGGeometryElement],
  rect: ["SVGRectElement", SVGGeometryElement],
  circle: ["SVGCircleElement", SVGGeometryElement],
  ellipse: ["SVGEllipseElement", SVGGeometryElement],
  line: ["SVGLineElement", SVGGeometryElement],
  polyline: ["SVGPolylineElement", SVGGeometryElement],
  polygon: ["SVGPolygonElement", SVGGeometryElement],
  symbol: ["SVGSymbolElement", SVGElement],
  marker: ["SVGMarkerElement", SVGElement],
  pattern: ["SVGPatternElement", SVGElement],
  mask: ["SVGMaskElement", SVGElement],
  clipPath: ["SVGClipPathElement", SVGElement],
  filter: ["SVGFilterElement", SVGElement],
  linearGradient: ["SVGLinearGradientElement", SVGElement],
  radialGradient: ["SVGRadialGradientElement", SVGElement],
  stop: ["SVGStopElement", SVGElement],
  title: ["SVGTitleElement", SVGElement],
  desc: ["SVGDescElement", SVGElement],
  metadata: ["SVGMetadataElement", SVGElement],
  style: ["SVGStyleElement", SVGElement],
  script: ["SVGScriptElement", SVGElement],
  view: ["SVGViewElement", SVGElement],
};
/** Every SVG element interface by name, e.g. `SVGPathElement`. */
export const svgInterfaces: Record<string, ElementClass> = { SVGElement, SVGGraphicsElement, SVGGeometryElement };
const svgByTag: Record<string, ElementClass> = {};
for (const [tag, [name, base]] of Object.entries(SVG_INTERFACES)) svgByTag[tag] = svgInterfaces[name] = defineInterface(name, base);

elementCtor.pick = (info: QInfo) => {
  if (info.ns === NS_HTML) {
    const C = htmlByTag[info.local];
    if (C !== undefined) return C as never;
    return (HTML_PLAIN.has(info.local) || info.local.includes("-") ? HTMLElement : HTMLUnknownElement) as never;
  }
  if (info.ns === NS_SVG) return (svgByTag[info.local] ?? SVGElement) as never;
  return Element as never;
};
ctors[ELEMENT] = Element as never;
ctors[ATTRIBUTE] = Attr as never;

for (const [C, tag] of [
  [Element, "Element"],
  [Attr, "Attr"],
  [NamedNodeMap, "NamedNodeMap"],
  [HTMLCollection, "HTMLCollection"],
  [DOMTokenList, "DOMTokenList"],
  [HTMLElement, "HTMLElement"],
  [HTMLUnknownElement, "HTMLUnknownElement"],
  [HTMLTemplateElement, "HTMLTemplateElement"],
  [HTMLMediaElement, "HTMLMediaElement"],
  [SVGElement, "SVGElement"],
  [SVGGraphicsElement, "SVGGraphicsElement"],
  [SVGGeometryElement, "SVGGeometryElement"],
  [SVGAnimatedString, "SVGAnimatedString"],
] as const) {
  Object.defineProperty(C.prototype, Symbol.toStringTag, { value: tag, configurable: true });
}

export { assertNode };
