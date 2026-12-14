// Public entry point. Everything here is a web-standard interface; `globals` collects them
// for `Object.assign(globalThis, globals)`.

import { EventTarget } from "./events.ts";
import { Node, NodeList } from "./node.ts";
import { CDATASection, CharacterData, Comment, ProcessingInstruction, Text } from "./chardata.ts";
import { Attr, DOMTokenList, Element, HTMLCollection, NamedNodeMap, SVGAnimatedString, htmlInterfaces, svgInterfaces } from "./element.ts";
import { CSSStyleDeclaration } from "./style.ts";
import { DOMImplementation, Document, DocumentFragment, DocumentType, XMLDocument, getDefaultDocument } from "./document.ts";
import { DOMParser, XMLSerializer } from "./parser.ts";
import { NodeFilter, NodeIterator, TreeWalker } from "./traversal.ts";
import { XPathEvaluator, XPathExpression, XPathResult } from "./xpath.ts";
import { AbstractRange, NodeRange, Range, StaticRange } from "./range.ts";

export { Node, NodeList, CharacterData, Text, CDATASection, Comment, ProcessingInstruction };
export { Element, Attr, NamedNodeMap, HTMLCollection, DOMTokenList, CSSStyleDeclaration, SVGAnimatedString };
export { Document, XMLDocument, DocumentType, DocumentFragment, DOMImplementation, DOMParser, XMLSerializer };
export { NodeFilter, NodeIterator, TreeWalker };
export { XPathEvaluator, XPathExpression, XPathResult };
export { AbstractRange, NodeRange, Range, StaticRange };
export type { DOMParserSupportedType } from "./parser.ts";
export type { StaticRangeInit } from "./range.ts";

export const { HTMLElement, HTMLUnknownElement, HTMLTemplateElement } = htmlInterfaces;
export const { SVGElement, SVGGraphicsElement, SVGGeometryElement, SVGSVGElement, SVGPathElement } = svgInterfaces;

/** Every interface this package implements, keyed by its global name. */
export const globals: Record<string, unknown> = {
  Node,
  NodeList,
  CharacterData,
  Text,
  CDATASection,
  Comment,
  ProcessingInstruction,
  Element,
  Attr,
  NamedNodeMap,
  HTMLCollection,
  DOMTokenList,
  CSSStyleDeclaration,
  SVGAnimatedString,
  Document,
  HTMLDocument: Document,
  XMLDocument,
  DocumentType,
  DocumentFragment,
  DOMImplementation,
  DOMParser,
  XMLSerializer,
  NodeFilter,
  NodeIterator,
  TreeWalker,
  XPathEvaluator,
  XPathExpression,
  XPathResult,
  AbstractRange,
  NodeRange,
  Range,
  StaticRange,
  ...htmlInterfaces,
  ...svgInterfaces,
};

/** An empty HTML document: the one `new Text()` and friends belong to. Not part of `globals`. */
export function defaultDocument(): Document {
  return getDefaultDocument();
}

export { EventTarget as NodeEventTarget };
