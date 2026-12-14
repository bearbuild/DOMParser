// DOMParser and XMLSerializer.

import { DOC_NODE, N, TEXT, domError, kId, kState, needArgs, qnameId } from "./internals.ts";
import { type Node, assertNode } from "./node.ts";
import { Document, currentURL, makeDocument } from "./document.ts";

const XML_TYPES = new Set(["text/xml", "application/xml", "application/xhtml+xml", "image/svg+xml"]);
const PARSERERROR_NS = "http://www.mozilla.org/newlayout/xml/parsererror.xml";

export type DOMParserSupportedType = "text/html" | "text/xml" | "application/xml" | "application/xhtml+xml" | "image/svg+xml";

export class DOMParser {
  parseFromString(string: string, type: DOMParserSupportedType): Document {
    needArgs(arguments.length, 2, "DOMParser.parseFromString");
    const doc = parse(`${string}`, `${type}`);
    doc[kState].url = currentURL();
    return doc;
  }
}

function parse(input: string, type: string): Document {
  if (type === "text/html") return makeDocument(N.parseHtml(input), true, "text/html");
  if (!XML_TYPES.has(type)) throw new TypeError(`DOMParser.parseFromString: "${type}" is not a supported type.`);
  const result = N.parseXml(input);
  return typeof result === "number" ? makeDocument(result, false, type, Document) : parserErrorDocument(input, type, result);
}

/** The `n`th line of `text` (1-based), without splitting the whole text. */
function lineOf(text: string, n: number): string {
  let start = 0;
  for (let i = 1; i < n; i++) {
    const next = text.indexOf("\n", start);
    if (next < 0) return "";
    start = next + 1;
  }
  const end = text.indexOf("\n", start);
  return text.slice(start, end < 0 ? undefined : end).replace(/\r$/, "");
}

/** A parse failure is reported as a document whose root is a `parsererror` element, not as an exception. */
function parserErrorDocument(input: string, type: string, error: { message: string; line: number; column: number }): Document {
  const doc = makeDocument(N.createDocument(false), false, type, Document);
  const d = doc[kState].idx;
  const located = error.line > 0;
  const root = N.createElement(d, qnameId(PARSERERROR_NS, null, "parsererror"));
  N.insertBefore(d, DOC_NODE, root, 0);
  const message = located ? `XML Parsing Error: ${error.message}\nLine Number ${error.line}, Column ${error.column}:` : `XML Parsing Error: ${error.message}`;
  N.insertBefore(d, root, N.createText(d, TEXT, message), 0);
  const source = N.createElement(d, qnameId(PARSERERROR_NS, null, "sourcetext"));
  N.insertBefore(d, root, source, 0);
  if (located) {
    const pointer = `${lineOf(input, error.line).slice(0, 200)}\n${"-".repeat(Math.min(200, Math.max(0, error.column - 1)))}^`;
    N.insertBefore(d, source, N.createText(d, TEXT, pointer), 0);
  }
  return doc;
}

export class XMLSerializer {
  serializeToString(root: Node): string {
    needArgs(arguments.length, 1, "XMLSerializer.serializeToString");
    assertNode(root);
    const xml = N.serializeXml(root[kState].idx, root[kId], false, false);
    if (xml === null) throw domError("InvalidStateError", "The node cannot be serialized.");
    return xml;
  }
}

Object.defineProperty(DOMParser.prototype, Symbol.toStringTag, { value: "DOMParser", configurable: true });
Object.defineProperty(XMLSerializer.prototype, Symbol.toStringTag, { value: "XMLSerializer", configurable: true });
