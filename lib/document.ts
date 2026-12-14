// Document, DocumentType, DocumentFragment and DOMImplementation.

import {
  CDATA,
  COMMENT,
  DOCTYPE,
  DOCUMENT,
  DOC_NODE,
  DocState,
  ELEMENT,
  FRAGMENT,
  INTERNAL,
  N,
  NS_HTML,
  NS_SVG,
  TEXT,
  asciiLower,
  atomStr,
  ctors,
  domError,
  extraOf,
  firstOf,
  kId,
  kState,
  kindOf,
  nameOf,
  needArgs,
  nextOf,
  qinfo,
  qnameId,
  setWrap,
  wrap,
} from "./internals.ts";
import { Node, type NodeList, adoptInto, assertNode, preInsert, removeNode } from "./node.ts";
import { type Comment, type ProcessingInstruction, type Text, type CDATASection, after, before, defaults, registerWrapper, replaceWith } from "./chardata.ts";
import {
  type Attr,
  type Element,
  type HTMLCollection,
  append,
  childElementCount,
  childrenOf,
  firstElementChild,
  getElementsByClassName,
  getElementsByTagName,
  getElementsByTagNameNS,
  lastElementChild,
  prepend,
  querySelector,
  querySelectorAll,
  replaceChildren,
} from "./element.ts";
import { assertAttributeLocalName, assertElementLocalName, isValidDoctypeName, validateAndExtract } from "./names.ts";
import { isXmlName } from "./xmlnames.ts";
import type { Range } from "./range.ts";

const kImplementation = Symbol("implementation");
const kChildren = Symbol("children");

/** Factories for interfaces defined in modules that depend on this one. */
export const factories: {
  createRange: ((doc: Document) => Range) | null;
  createNodeIterator: ((root: Node, whatToShow: number, filter: unknown) => unknown) | null;
  createTreeWalker: ((root: Node, whatToShow: number, filter: unknown) => unknown) | null;
  evaluate: ((expression: string, contextNode: Node, resolver: unknown, type: number, result: unknown) => unknown) | null;
  createExpression: ((expression: string, resolver: unknown) => unknown) | null;
} = { createRange: null, createNodeIterator: null, createTreeWalker: null, evaluate: null, createExpression: null };

type DocumentClass = new (tok: symbol, s: DocState, id: number) => Document;

/** Wraps a native document as a `Document` (or `XMLDocument`). */
export function makeDocument(idx: number, isHtml: boolean, contentType: string, Class: DocumentClass = isHtml ? Document : XMLDocument): Document {
  const s = new DocState(idx, isHtml, contentType);
  const doc = new Class(INTERNAL, s, DOC_NODE);
  setWrap(s, DOC_NODE, doc);
  return doc;
}

function getElementById(root: Node, id: string): Element | null {
  const s = root[kState];
  if (`${id}` === "") return null;
  return wrap(s, N.getElementById(s.idx, root[kId], `${id}`)) as Element | null;
}

export class Document extends Node {
  declare [kImplementation]?: DOMImplementation;
  declare [kChildren]?: HTMLCollection;

  constructor(tok?: symbol, s?: DocState, id?: number) {
    if (tok === INTERNAL) {
      super(INTERNAL, s, id);
    } else {
      const state = new DocState(N.createDocument(false), false, "application/xml");
      super(INTERNAL, state, DOC_NODE);
      setWrap(state, DOC_NODE, this);
    }
  }

  /** Parses HTML into a new document, like `new DOMParser().parseFromString(html, "text/html")`. */
  static parseHTMLUnsafe(html: string): Document {
    return makeDocument(N.parseHtml(`${html}`), true, "text/html");
  }

  get implementation(): DOMImplementation {
    return (this[kImplementation] ??= new DOMImplementation(INTERNAL, this));
  }

  get URL(): string {
    return this[kState].url;
  }

  get documentURI(): string {
    return this[kState].url;
  }

  get compatMode(): string {
    return N.quirksMode(this[kState].idx) === 1 ? "BackCompat" : "CSS1Compat";
  }

  get characterSet(): string {
    return "UTF-8";
  }

  get charset(): string {
    return "UTF-8";
  }

  get inputEncoding(): string {
    return "UTF-8";
  }

  get contentType(): string {
    return this[kState].contentType;
  }

  get doctype(): DocumentType | null {
    const s = this[kState];
    for (let c = firstOf(s, DOC_NODE); c !== 0; c = nextOf(s, c)) if (kindOf(s, c) === DOCTYPE) return wrap(s, c) as DocumentType;
    return null;
  }

  get documentElement(): Element | null {
    return firstElementChild(this);
  }

  /** The root <svg> element, if that is what the document element is. */
  get rootElement(): Element | null {
    const root = this.documentElement;
    return root !== null && root.namespaceURI === NS_SVG && root.localName === "svg" ? root : null;
  }

  get defaultView(): null {
    return null;
  }

  get location(): null {
    return null;
  }

  get readyState(): string {
    return "complete";
  }

  getElementsByTagName(qualifiedName: string): HTMLCollection {
    needArgs(arguments.length, 1, "Document.getElementsByTagName");
    return getElementsByTagName(this, qualifiedName);
  }

  getElementsByTagNameNS(namespace: string | null, localName: string): HTMLCollection {
    needArgs(arguments.length, 2, "Document.getElementsByTagNameNS");
    return getElementsByTagNameNS(this, namespace, localName);
  }

  getElementsByClassName(classNames: string): HTMLCollection {
    needArgs(arguments.length, 1, "Document.getElementsByClassName");
    return getElementsByClassName(this, classNames);
  }

  getElementsByName(name: string): NodeList {
    needArgs(arguments.length, 1, "Document.getElementsByName");
    return querySelectorAll(this, `[name="${`${name}`.replace(/["\\]/g, "\\$&")}"]`);
  }

  getElementById(id: string): Element | null {
    needArgs(arguments.length, 1, "Document.getElementById");
    return getElementById(this, id);
  }

  createElement(localName: string, _options?: unknown): Element {
    needArgs(arguments.length, 1, "Document.createElement");
    const s = this[kState];
    localName = `${localName}`;
    assertElementLocalName(localName);
    if (s.isHtml) localName = asciiLower(localName);
    const ns = s.isHtml || s.contentType === "application/xhtml+xml" ? NS_HTML : null;
    return wrap(s, N.createElement(s.idx, qnameId(ns, null, localName))) as Element;
  }

  createElementNS(namespace: string | null, qualifiedName: string, _options?: unknown): Element {
    needArgs(arguments.length, 2, "Document.createElementNS");
    const s = this[kState];
    const [ns, prefix, local] = validateAndExtract(namespace, `${qualifiedName}`, "element");
    return wrap(s, N.createElement(s.idx, qnameId(ns, prefix, local))) as Element;
  }

  createDocumentFragment(): DocumentFragment {
    const s = this[kState];
    return wrap(s, N.createFragment(s.idx)) as DocumentFragment;
  }

  createTextNode(data: string): Text {
    needArgs(arguments.length, 1, "Document.createTextNode");
    const s = this[kState];
    return wrap(s, N.createText(s.idx, TEXT, `${data}`)) as Text;
  }

  createCDATASection(data: string): CDATASection {
    needArgs(arguments.length, 1, "Document.createCDATASection");
    const s = this[kState];
    if (s.isHtml) throw domError("NotSupportedError", "HTML documents have no CDATA sections.");
    data = `${data}`;
    if (data.includes("]]>")) throw domError("InvalidCharacterError", 'CDATA section data cannot contain "]]>".');
    return wrap(s, N.createText(s.idx, CDATA, data)) as CDATASection;
  }

  createComment(data: string): Comment {
    needArgs(arguments.length, 1, "Document.createComment");
    const s = this[kState];
    return wrap(s, N.createText(s.idx, COMMENT, `${data}`)) as Comment;
  }

  createProcessingInstruction(target: string, data: string): ProcessingInstruction {
    needArgs(arguments.length, 2, "Document.createProcessingInstruction");
    const s = this[kState];
    target = `${target}`;
    data = `${data}`;
    if (!isXmlName(target)) throw domError("InvalidCharacterError", `"${target}" is not a valid processing instruction target.`);
    if (data.includes("?>")) throw domError("InvalidCharacterError", 'Processing instruction data cannot contain "?>".');
    return wrap(s, N.createPi(s.idx, target, data)) as ProcessingInstruction;
  }

  importNode(node: Node, options: boolean | { selfOnly?: boolean } = false): Node {
    needArgs(arguments.length, 1, "Document.importNode");
    assertNode(node);
    if (kindOf(node[kState], node[kId]) === DOCUMENT) throw domError("NotSupportedError", "Documents cannot be imported.");
    const deep = typeof options === "object" && options !== null ? !options.selfOnly : !!options;
    const s = this[kState];
    return wrap(s, N.cloneNode(node[kState].idx, node[kId], s.idx, deep))!;
  }

  adoptNode(node: Node): Node {
    needArgs(arguments.length, 1, "Document.adoptNode");
    assertNode(node);
    const kind = kindOf(node[kState], node[kId]);
    if (kind === DOCUMENT) throw domError("NotSupportedError", "Documents cannot be adopted.");
    // Template contents stay with their template.
    if (kind === FRAGMENT && extraOf(node[kState], node[kId]) !== 0) return node;
    adoptInto(node, this[kState]);
    return node;
  }

  createAttribute(localName: string): Attr {
    needArgs(arguments.length, 1, "Document.createAttribute");
    const s = this[kState];
    localName = `${localName}`;
    assertAttributeLocalName(localName);
    if (s.isHtml) localName = asciiLower(localName);
    return wrap(s, N.createAttr(s.idx, qnameId(null, null, localName), "")) as Attr;
  }

  createAttributeNS(namespace: string | null, qualifiedName: string): Attr {
    needArgs(arguments.length, 2, "Document.createAttributeNS");
    const s = this[kState];
    const [ns, prefix, local] = validateAndExtract(namespace, `${qualifiedName}`, "attribute");
    return wrap(s, N.createAttr(s.idx, qnameId(ns, prefix, local), "")) as Attr;
  }

  createEvent(_interface: string): never {
    throw domError("NotSupportedError", "Events are not supported.");
  }

  createRange(): Range {
    if (factories.createRange === null) throw domError("NotSupportedError", "Range is not available.");
    return factories.createRange(this);
  }

  createNodeIterator(root: Node, whatToShow = 0xffffffff, filter: unknown = null): unknown {
    needArgs(arguments.length, 1, "Document.createNodeIterator");
    assertNode(root);
    return factories.createNodeIterator!(root, whatToShow >>> 0, filter);
  }

  createTreeWalker(root: Node, whatToShow = 0xffffffff, filter: unknown = null): unknown {
    needArgs(arguments.length, 1, "Document.createTreeWalker");
    assertNode(root);
    return factories.createTreeWalker!(root, whatToShow >>> 0, filter);
  }

  evaluate(expression: string, contextNode: Node, resolver: unknown = null, type = 0, result: unknown = null): unknown {
    needArgs(arguments.length, 2, "Document.evaluate");
    return factories.evaluate!(`${expression}`, contextNode, resolver, type, result);
  }

  createExpression(expression: string, resolver: unknown = null): unknown {
    needArgs(arguments.length, 1, "Document.createExpression");
    return factories.createExpression!(`${expression}`, resolver);
  }

  createNSResolver(nodeResolver: Node): Node {
    needArgs(arguments.length, 1, "Document.createNSResolver");
    return nodeResolver;
  }

  override cloneNode(deep = false): Node {
    const s = this[kState];
    const copy = makeDocument(N.createDocument(s.isHtml), s.isHtml, s.contentType, this.constructor as DocumentClass);
    const cs = copy[kState];
    N.setDocumentMode(cs.idx, s.isHtml, N.quirksMode(s.idx));
    cs.url = s.url;
    if (deep) {
      for (let c = firstOf(s, DOC_NODE); c !== 0; c = nextOf(s, c)) N.insertBefore(cs.idx, DOC_NODE, N.cloneNode(s.idx, c, cs.idx, true), 0);
    }
    return copy;
  }

  // HTML conveniences
  get head(): Element | null {
    return htmlChild(this, "head");
  }

  get body(): Element | null {
    return htmlChild(this, "body") ?? htmlChild(this, "frameset");
  }

  get title(): string {
    const root = this.documentElement;
    if (root === null) return "";
    const title = root.namespaceURI === NS_SVG && root.localName === "svg" ? svgTitle(root) : this.querySelector("title");
    return (title?.textContent ?? "").replace(/[\t\n\f\r ]+/g, " ").replace(/^ | $/g, "");
  }

  set title(value: string) {
    const root = this.documentElement;
    if (root === null) return;
    if (root.namespaceURI === NS_SVG && root.localName === "svg") {
      let title = svgTitle(root);
      if (title === null) {
        title = this.createElementNS(NS_SVG, "title");
        root.insertBefore(title, root.firstChild);
      }
      title.textContent = `${value}`;
    } else if (root.namespaceURI === NS_HTML) {
      let title = this.querySelector("title");
      const head = this.head;
      if (title === null && head === null) return;
      if (title === null) title = head!.appendChild(this.createElementNS(NS_HTML, "title")) as Element;
      title.textContent = `${value}`;
    }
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
    needArgs(arguments.length, 1, "Document.querySelector");
    return querySelector(this, selectors);
  }

  querySelectorAll(selectors: string): NodeList {
    needArgs(arguments.length, 1, "Document.querySelectorAll");
    return querySelectorAll(this, selectors);
  }
}

function svgTitle(root: Element): Element | null {
  for (const child of root.children) if (child.namespaceURI === NS_SVG && child.localName === "title") return child;
  return null;
}

/** The first `local` child of an HTML document element. */
function htmlChild(doc: Document, local: string): Element | null {
  const s = doc[kState];
  const root = doc.documentElement;
  if (root === null || root.namespaceURI !== NS_HTML || root.localName !== "html") return null;
  for (let c = firstOf(s, root[kId]); c !== 0; c = nextOf(s, c)) {
    if (kindOf(s, c) !== ELEMENT) continue;
    const q = qinfo(nameOf(s, c));
    if (q.ns === NS_HTML && q.local === local) return wrap(s, c) as Element;
  }
  return null;
}

export class XMLDocument extends Document {}

export class DocumentType extends Node {
  get name(): string {
    return atomStr(nameOf(this[kState], this[kId]));
  }

  get publicId(): string {
    return N.doctypeIds(this[kState].idx, this[kId])[0]!;
  }

  get systemId(): string {
    return N.doctypeIds(this[kState].idx, this[kId])[1]!;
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

export class DocumentFragment extends Node {
  declare [kChildren]?: HTMLCollection;

  constructor(tok?: symbol, s?: DocState, id?: number) {
    if (tok === INTERNAL) {
      super(INTERNAL, s, id);
    } else {
      const state = defaults.state();
      super(INTERNAL, state, N.createFragment(state.idx));
      registerWrapper(this);
    }
  }

  getElementById(id: string): Element | null {
    needArgs(arguments.length, 1, "DocumentFragment.getElementById");
    return getElementById(this, id);
  }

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
    needArgs(arguments.length, 1, "DocumentFragment.querySelector");
    return querySelector(this, selectors);
  }

  querySelectorAll(selectors: string): NodeList {
    needArgs(arguments.length, 1, "DocumentFragment.querySelectorAll");
    return querySelectorAll(this, selectors);
  }
}

export class DOMImplementation {
  #document: Document;

  constructor(tok?: symbol, doc?: Document) {
    if (tok !== INTERNAL) throw new TypeError("Illegal constructor");
    this.#document = doc!;
  }

  createDocumentType(name: string, publicId: string, systemId: string): DocumentType {
    needArgs(arguments.length, 3, "DOMImplementation.createDocumentType");
    name = `${name}`;
    if (!isValidDoctypeName(name)) throw domError("InvalidCharacterError", `"${name}" is not a valid doctype name.`);
    const s = this.#document[kState];
    return wrap(s, N.createDoctype(s.idx, name, `${publicId}`, `${systemId}`)) as DocumentType;
  }

  createDocument(namespace: string | null, qualifiedName: string | null, doctype: DocumentType | null = null): XMLDocument {
    needArgs(arguments.length, 2, "DOMImplementation.createDocument");
    const ns = namespace === null || namespace === undefined || namespace === "" ? null : `${namespace}`;
    const contentType = ns === NS_HTML ? "application/xhtml+xml" : ns === NS_SVG ? "image/svg+xml" : "application/xml";
    const name = qualifiedName === null ? "" : `${qualifiedName}`;
    // Validate before creating anything.
    const parts = name === "" ? null : validateAndExtract(ns, name, "element");
    if (doctype !== null && doctype !== undefined) assertNode(doctype);
    const doc = makeDocument(N.createDocument(false), false, contentType, XMLDocument);
    const s = doc[kState];
    if (doctype !== null && doctype !== undefined) preInsert(doctype, doc, null);
    if (parts !== null) preInsert(wrap(s, N.createElement(s.idx, qnameId(parts[0], parts[1], parts[2])))!, doc, null);
    return doc;
  }

  createHTMLDocument(title?: string): Document {
    const doc = makeDocument(N.createDocument(true), true, "text/html");
    const s = doc[kState];
    const el = (local: string, parent: number): number => {
      const id = N.createElement(s.idx, qnameId(NS_HTML, null, local));
      N.insertBefore(s.idx, parent, id, 0);
      return id;
    };
    N.insertBefore(s.idx, DOC_NODE, N.createDoctype(s.idx, "html", "", ""), 0);
    const html = el("html", DOC_NODE);
    const head = el("head", html);
    if (title !== undefined) N.insertBefore(s.idx, el("title", head), N.createText(s.idx, TEXT, `${title}`), 0);
    el("body", html);
    return doc;
  }

  hasFeature(): boolean {
    return true;
  }
}

let defaultDocument: Document | undefined;
/** The document that `new Text()`, `new Comment()` and `new DocumentFragment()` belong to. */
/** The current document's URL, which documents made by DOMParser take. */
export function currentURL(): string {
  return defaultDocument === undefined ? "about:blank" : defaultDocument[kState].url;
}

export function getDefaultDocument(): Document {
  return (defaultDocument ??= makeDocument(N.createDocument(true), true, "text/html"));
}
/** Makes `doc` the document that constructors and parsers treat as the current one. */
export function setDefaultDocument(doc: Document | undefined): void {
  defaultDocument = doc;
}
defaults.state = () => getDefaultDocument()[kState];

Object.defineProperty(DocumentType.prototype, Symbol.unscopables, {
  value: Object.assign(Object.create(null), { before: true, after: true, replaceWith: true, remove: true }),
  configurable: true,
});
for (const C of [Document, DocumentFragment]) {
  Object.defineProperty(C.prototype, Symbol.unscopables, {
    value: Object.assign(Object.create(null), { prepend: true, append: true, replaceChildren: true }),
    configurable: true,
  });
}

ctors[DOCTYPE] = DocumentType as never;
ctors[FRAGMENT] = DocumentFragment as never;
ctors[DOCUMENT] = Document as never;

for (const [C, tag] of [
  [Document, "Document"],
  [XMLDocument, "XMLDocument"],
  [DocumentType, "DocumentType"],
  [DocumentFragment, "DocumentFragment"],
  [DOMImplementation, "DOMImplementation"],
] as const) {
  Object.defineProperty(C.prototype, Symbol.toStringTag, { value: tag, configurable: true });
}
