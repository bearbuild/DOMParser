// DOMParser and XMLSerializer.

import { DOC_NODE, N, TEXT, domError, kId, kState, needArgs, qnameId } from "./internals.ts";
import { type Node, assertNode } from "./node.ts";
import { type Document, XMLDocument, currentURL, makeDocument } from "./document.ts";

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

function parse(string: string, type: string): Document {
  {
    const input = `${string}`;
    const mime = `${type}`;
    if (mime === "text/html") return makeDocument(N.parseHtml(input), true, "text/html");
    if (!XML_TYPES.has(mime)) {
      throw new TypeError(`DOMParser.parseFromString: "${mime}" is not a supported type.`);
    }
    const r = N.parseXml(input);
    if (typeof r === "number") return makeDocument(r, false, mime, XMLDocument);
    // A parse failure is reported as a document, not an exception.
    const doc = makeDocument(N.createDocument(false), false, mime, XMLDocument);
    const d = doc[kState].idx;
    const root = N.createElement(d, qnameId(PARSERERROR_NS, null, "parsererror"));
    N.insertBefore(d, DOC_NODE, root, 0);
    const where = r.line > 0 ? `\nLine Number ${r.line}, Column ${r.column}:` : "";
    N.insertBefore(d, root, N.createText(d, TEXT, `XML Parsing Error: ${r.message}${where}`), 0);
    const source = N.createElement(d, qnameId(PARSERERROR_NS, null, "sourcetext"));
    N.insertBefore(d, root, source, 0);
    if (r.line > 0) {
      const line = input.split(/\r\n|\r|\n/)[r.line - 1] ?? "";
      N.insertBefore(d, source, N.createText(d, TEXT, `${line}\n${"-".repeat(Math.max(0, r.column - 1))}^`), 0);
    }
    return doc;
  }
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
