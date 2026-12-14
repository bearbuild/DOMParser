import { describe, expect, test } from "bun:test";
import { Attr, DOMParser, type Document, type Node, XPathEvaluator, XPathExpression, XPathResult } from "../lib/index.ts";

const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";

const SVG = `<?xml version="1.0"?>
<?style href="a.css"?>
<svg xmlns="${SVG_NS}" xmlns:xlink="${XLINK_NS}" xml:lang="en" viewBox="0 0 10 10">
  <!-- layers -->
  <g id="walls" class="layer">
    <path id="p1" d="M0 0"/>
    <path id="p2" d="M1 1"/>
    <use xlink:href="#p1" x="2.50"/>
    <text xml:lang="de-AT">Wand <tspan>eins</tspan><![CDATA[ & zwei]]></text>
  </g>
  <g id="doors">
    <path id="p3" d="M2 2"/>
    <plain xmlns="" id="n1">no namespace</plain>
  </g>
</svg>`;

const BOOKS = `<library>
  <book id="b1" year="1999" price="10.50"><title>Alpha</title><author>Ann</author></book>
  <book id="b2" year="2005" price="20"><title>Beta</title><author>Bob</author><author>Cy</author></book>
  <book id="b3" year="2012" price="5.25"><title>Gamma</title></book>
  <magazine id="m1" year="2005"><title>Delta</title></magazine>
</library>`;

function xml(source: string): Document {
  return new DOMParser().parseFromString(source, "application/xml");
}

function html(source: string): Document {
  return new DOMParser().parseFromString(source, "text/html");
}

function resolver(prefix: string | null): string | null {
  return prefix === "s" ? SVG_NS : prefix === "xl" ? XLINK_NS : prefix === "xml" ? "http://www.w3.org/XML/1998/namespace" : null;
}

function evaluate(doc: Document, expression: string, context: Node, type: number, ns: unknown = resolver): XPathResult {
  const result = doc.evaluate(expression, context, ns, type);
  if (!(result instanceof XPathResult)) throw new Error("not an XPathResult");
  return result;
}

function nodes(doc: Document, expression: string, context: Node = doc, ns: unknown = resolver): Node[] {
  const result = evaluate(doc, expression, context, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, ns);
  const out: Node[] = [];
  for (let i = 0; i < result.snapshotLength; i++) {
    const node = result.snapshotItem(i);
    if (node !== null) out.push(node);
  }
  return out;
}

/** The `id` attributes of the elements an expression selects. */
function ids(doc: Document, expression: string, context: Node = doc): string[] {
  return nodes(doc, expression, context).map((n) => str(doc, "string(@id)", n));
}

function str(doc: Document, expression: string, context: Node = doc): string {
  return evaluate(doc, expression, context, XPathResult.STRING_TYPE).stringValue;
}

function num(doc: Document, expression: string, context: Node = doc): number {
  return evaluate(doc, expression, context, XPathResult.NUMBER_TYPE).numberValue;
}

function bool(doc: Document, expression: string, context: Node = doc): boolean {
  return evaluate(doc, expression, context, XPathResult.BOOLEAN_TYPE).booleanValue;
}

function first(doc: Document, expression: string, context: Node = doc): Node {
  const node = evaluate(doc, expression, context, XPathResult.FIRST_ORDERED_NODE_TYPE).singleNodeValue;
  if (node === null) throw new Error(`${expression} selected nothing`);
  return node;
}

describe("namespaces in XML and SVG", () => {
  const doc = xml(SVG);

  test("an unprefixed name only matches elements in no namespace", () => {
    expect(nodes(doc, "//path")).toEqual([]);
    expect(ids(doc, "//plain")).toEqual(["n1"]);
    expect(nodes(doc, "/svg")).toEqual([]);
  });

  test("prefixed names resolve through the resolver", () => {
    expect(ids(doc, "//s:path")).toEqual(["p1", "p2", "p3"]);
    expect(ids(doc, "/s:svg/s:g")).toEqual(["walls", "doors"]);
    expect(ids(doc, "//s:*[@id]")).toEqual(["walls", "p1", "p2", "doors", "p3"]);
    expect(ids(doc, "//s:g/*[not(self::s:*)]")).toEqual(["n1"]);
    expect(nodes(doc, "//s:plain")).toEqual([]);
  });

  test("the prefix in the expression need not be the one in the document", () => {
    expect(str(doc, "//s:use/@xl:href")).toBe("#p1");
    expect(nodes(doc, "//@xl:*").length).toBe(1);
    expect(nodes(doc, "//s:use/@href")).toEqual([]);
  });

  test("a node resolves prefixes with its in-scope namespaces", () => {
    const root = doc.documentElement!;
    expect(nodes(doc, "//xlink:*", doc, root)).toEqual([]);
    expect(nodes(doc, "//*[@xlink:href]", doc, root).length).toBe(1);
    expect(nodes(doc, "//*[@xlink:href]", doc, { lookupNamespaceURI: () => XLINK_NS }).length).toBe(1);
  });

  test("an unresolved prefix is a NamespaceError", () => {
    for (const ns of [null, undefined, () => null, () => undefined, { lookupNamespaceURI: () => null }, doc.documentElement!]) {
      expect(() => doc.evaluate("//nope:path", doc, ns)).toThrow(expect.objectContaining({ name: "NamespaceError" }));
    }
    expect(() => doc.evaluate("//s:path", doc, 5)).toThrow(TypeError);
    // No prefix, so the resolver is never consulted.
    expect(nodes(doc, "//plain", doc, null).length).toBe(1);
  });

  test("the resolver is asked once per distinct prefix, when the expression is compiled", () => {
    const asked: (string | null)[] = [];
    const ns = (prefix: string | null): string | null => {
      asked.push(prefix);
      return resolver(prefix);
    };
    const expression = doc.createExpression("//s:g/s:path[@xl:href or s:x]", ns);
    expect(asked).toEqual(["s", "xl"]);
    if (!(expression instanceof XPathExpression)) throw new Error("not an XPathExpression");
    expect(expression.evaluate(doc, XPathResult.NUMBER_TYPE).numberValue).toBeNaN();
    expect(expression.evaluate(doc, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE).snapshotLength).toBe(0);
    expect(asked.length).toBe(2);
  });

  test("namespace declarations are not attributes", () => {
    expect(nodes(doc, "/s:svg/@*").map((a) => a.nodeName)).toEqual(["xml:lang", "viewBox"]);
    expect(nodes(doc, "//@xmlns").length).toBe(0);
    expect(nodes(doc, "//namespace::*").length).toBe(0);
  });

  test("name functions", () => {
    expect(str(doc, "name(/*)")).toBe("svg");
    expect(str(doc, "namespace-uri(/*)")).toBe(SVG_NS);
    expect(str(doc, "name(//@xl:href)")).toBe("xlink:href");
    expect(str(doc, "local-name(//@xl:href)")).toBe("href");
    expect(str(doc, "namespace-uri(//@xl:href)")).toBe(XLINK_NS);
    expect(str(doc, "namespace-uri(//plain)")).toBe("");
    expect(str(doc, "name(/processing-instruction())")).toBe("style");
    expect(str(doc, "name(/comment())")).toBe("");
    expect(str(doc, "name(/)")).toBe("");
    expect(str(doc, "local-name()", doc.documentElement!)).toBe("svg");
  });

  test("lang() follows xml:lang down the tree", () => {
    expect(ids(doc, "//s:path[lang('en')]").length).toBe(3);
    expect(bool(doc, "lang('de')", first(doc, "//s:tspan"))).toBe(true);
    expect(bool(doc, "lang('DE-at')", first(doc, "//s:tspan/text()"))).toBe(true);
    expect(bool(doc, "lang('en')", first(doc, "//s:tspan"))).toBe(false);
    expect(bool(doc, "lang('d')", first(doc, "//s:tspan"))).toBe(false);
    expect(bool(doc, "lang('en')")).toBe(false);
  });
});

describe("node types and string-values", () => {
  const doc = xml(SVG);

  test("attribute nodes are returned as Attr", () => {
    const attrs = nodes(doc, "//s:path/@id");
    expect(attrs.map((a) => a.nodeValue)).toEqual(["p1", "p2", "p3"]);
    expect(attrs.every((a) => a instanceof Attr)).toBe(true);
    const p1 = first(doc, "//s:path");
    expect(attrs[0]).toBe(first(doc, "@id", p1));
    expect(first(doc, "..", attrs[0]!)).toBe(p1);
    expect(nodes(doc, "@*", p1).map((a) => a.nodeName)).toEqual(["id", "d"]);
  });

  test("an element and its attributes sort element first, attributes in order", () => {
    const got = nodes(doc, "//s:use/@* | //s:use | //s:use/@x");
    expect(got.map((n) => n.nodeName)).toEqual(["use", "xlink:href", "x"]);
  });

  test("text, CDATA, comment and processing-instruction nodes", () => {
    const text = first(doc, "//s:text");
    expect(nodes(doc, "text()", text).map((n) => [n.nodeType, n.nodeValue])).toEqual([
      [3, "Wand "],
      [4, " & zwei"],
    ]);
    expect(str(doc, "string(//s:text)")).toBe("Wand eins & zwei");
    expect(nodes(doc, ".//text()", text).length).toBe(3);
    expect(nodes(doc, "//comment()").map((n) => n.nodeValue)).toEqual([" layers "]);
    expect(nodes(doc, "/processing-instruction()").map((n) => n.nodeValue)).toEqual(['href="a.css"']);
    expect(nodes(doc, "/processing-instruction('style')").length).toBe(1);
    expect(nodes(doc, "/processing-instruction('other')").length).toBe(0);
    expect(nodes(doc, "/node()").map((n) => n.nodeType)).toEqual([7, 1]);
    expect(str(doc, "string(/comment())")).toBe("");
    expect(str(doc, "//s:g[2]/comment() | //s:use/@x")).toBe("2.50");
  });

  test("the root node", () => {
    expect(nodes(doc, "/")).toEqual([doc]);
    expect(nodes(doc, "/", first(doc, "//s:path/@d"))).toEqual([doc]);
    expect(nodes(doc, "//s:tspan/ancestor::node()").map((n) => n.nodeName)).toEqual(["#document", "svg", "g", "text"]);
    expect(nodes(doc, "/..")).toEqual([]);
  });

  test("a detached subtree is its own tree", () => {
    const g = first(doc, "//s:g").cloneNode(true);
    expect(nodes(doc, "/", g)).toEqual([g]);
    expect(nodes(doc, "//s:path", g).length).toBe(2);
    expect(nodes(doc, "id('p3')", g).length).toBe(0);
    const orphan = doc.createAttribute("lone");
    orphan.value = "v";
    expect(str(doc, "concat(name(), '=', .)", orphan)).toBe("lone=v");
    expect(nodes(doc, "/ | .. | following::* | preceding::* | *", orphan)).toEqual([]);
    expect(nodes(doc, "self::node() | ancestor-or-self::node()", orphan)).toEqual([orphan]);
  });

  test("doctype and fragment contexts are refused", () => {
    const page = html("<!DOCTYPE html><p>x</p>");
    expect(() => page.evaluate(".", page.doctype!)).toThrow(expect.objectContaining({ name: "NotSupportedError" }));
    expect(() => page.evaluate(".", page.createDocumentFragment())).toThrow(expect.objectContaining({ name: "NotSupportedError" }));
  });
});

describe("axes and positional predicates", () => {
  const doc = xml(BOOKS);

  test("forward axes count in document order", () => {
    expect(ids(doc, "/library/*[1]")).toEqual(["b1"]);
    expect(ids(doc, "/library/book[last()]")).toEqual(["b3"]);
    expect(ids(doc, "/library/*[position() > 1][2]")).toEqual(["b3"]);
    expect(ids(doc, "//book[1]/following-sibling::*[1]")).toEqual(["b2"]);
    expect(ids(doc, "//book[1]/following-sibling::*[last()]")).toEqual(["m1"]);
    expect(ids(doc, "//book[1]/following::*[@id][2]")).toEqual(["b3"]);
    expect(str(doc, "//book[2]/descendant::*[2]")).toBe("Bob");
  });

  test("reverse axes count in reverse document order", () => {
    expect(ids(doc, "//magazine/preceding-sibling::*[1]")).toEqual(["b3"]);
    expect(ids(doc, "//magazine/preceding-sibling::*[last()]")).toEqual(["b1"]);
    expect(ids(doc, "//magazine/preceding-sibling::book[position() < 3]")).toEqual(["b2", "b3"]);
    expect(str(doc, "//magazine/preceding::*[1]")).toBe("Gamma");
    expect(str(doc, "//magazine/preceding::author[1]")).toBe("Cy");
    expect(str(doc, "//magazine/preceding::author[last()]")).toBe("Ann");
    expect(str(doc, "name(//author[.='Cy']/ancestor::*[1])")).toBe("book");
    expect(str(doc, "name(//author[.='Cy']/ancestor::*[last()])")).toBe("library");
    expect(str(doc, "name(//author[.='Cy']/ancestor-or-self::*[1])")).toBe("author");
    expect(ids(doc, "//title/ancestor::*[1]")).toEqual(["b1", "b2", "b3", "m1"]);
  });

  test("a parenthesized node-set counts in document order whatever axis made it", () => {
    expect(ids(doc, "(//magazine/preceding-sibling::*)[1]")).toEqual(["b1"]);
    expect(ids(doc, "(//magazine/preceding-sibling::*)[last()]")).toEqual(["b3"]);
    expect(str(doc, "name((//author[.='Cy']/ancestor::*)[1])")).toBe("library");
    expect(str(doc, "(//author)[2]")).toBe("Bob");
    expect(nodes(doc, "//author[2]").map((n) => n.textContent)).toEqual(["Cy"]);
  });

  test("preceding excludes ancestors, following excludes descendants", () => {
    const cy = first(doc, "//author[.='Cy']");
    expect(nodes(doc, "preceding::*", cy).map((n) => n.textContent)).toEqual(["AlphaAnn", "Alpha", "Ann", "Beta", "Bob"]);
    expect(ids(doc, "following::*[@id]", cy)).toEqual(["b3", "m1"]);
    expect(ids(doc, "//book[2]/following::*[@id]")).toEqual(["b3", "m1"]);
    expect(num(doc, "count(//book[2]/@id/following::*)")).toBe(7);
    expect(num(doc, "count(//book[2]/@id/preceding::*)")).toBe(3);
    expect(num(doc, "count(//book[2]/@id/ancestor::*)")).toBe(2);
  });

  test("unions and // return document order without duplicates", () => {
    expect(ids(doc, "//magazine | //book[2] | //book[2] | /library/*[1]")).toEqual(["b1", "b2", "m1"]);
    expect(ids(doc, "//title/.. | //author/..")).toEqual(["b1", "b2", "b3", "m1"]);
    expect(ids(doc, "//*/ancestor-or-self::*[@id]")).toEqual(["b1", "b2", "b3", "m1"]);
    expect(num(doc, "count(//node()/descendant-or-self::title)")).toBe(4);
    expect(ids(doc, "//book//author/ancestor::book//title/..")).toEqual(["b1", "b2"]);
    expect(nodes(doc, "//author[1]").map((n) => n.textContent)).toEqual(["Ann", "Bob"]);
    expect(nodes(doc, "/descendant::author[1]").map((n) => n.textContent)).toEqual(["Ann"]);
  });

  test("nested predicates keep their own context", () => {
    expect(ids(doc, "//book[author[2]]")).toEqual(["b2"]);
    expect(ids(doc, "//book[count(author) = 0 or title = 'Alpha']")).toEqual(["b1", "b3"]);
    expect(ids(doc, "//*[@year = //magazine/@year][position() = last()]")).toEqual(["m1"]);
    expect(ids(doc, "//book[@year > 2000][1]")).toEqual(["b2"]);
    expect(ids(doc, "//book[1][@year > 2000]")).toEqual([]);
    expect(ids(doc, "//book[position() = 2 or position() = last()]")).toEqual(["b2", "b3"]);
    expect(ids(doc, "//book[last() - 1]")).toEqual(["b2"]);
    expect(ids(doc, "//book[1.5]")).toEqual([]);
  });

  test("id()", () => {
    expect(ids(doc, "id('m1 b2 nope b2')")).toEqual(["b2", "m1"]);
    expect(str(doc, "id('b3')/title")).toBe("Gamma");
    expect(ids(doc, "id(//book[1]/@id)")).toEqual(["b1"]);
  });
});

describe("comparisons and conversions", () => {
  const doc = xml(BOOKS);

  test("node-sets compare existentially", () => {
    expect(bool(doc, "//book/@year = 2005")).toBe(true);
    expect(bool(doc, "//book/@year != 2005")).toBe(true);
    expect(bool(doc, "not(//book/@year = 1066)")).toBe(true);
    expect(bool(doc, "//book/@year = //magazine/@year")).toBe(true);
    expect(bool(doc, "//magazine/@year != //magazine/@year")).toBe(false);
    expect(bool(doc, "//book/@price < 6")).toBe(true);
    expect(bool(doc, "6 > //book/@price")).toBe(true);
    expect(bool(doc, "//book/@price > 20")).toBe(false);
    expect(bool(doc, "//book/@price >= //book/@year")).toBe(false);
    expect(bool(doc, "//book/@year > //book/@price")).toBe(true);
    expect(bool(doc, "//nothing = //nothing")).toBe(false);
    expect(bool(doc, "//nothing != 1")).toBe(false);
    expect(bool(doc, "//nothing = false()")).toBe(true);
    expect(bool(doc, "//book = true()")).toBe(true);
    expect(bool(doc, "//title = 'Beta'")).toBe(true);
    expect(bool(doc, "'Beta' = //title")).toBe(true);
  });

  test("scalars compare by the wider type", () => {
    expect(bool(doc, "'1' = 1")).toBe(true);
    expect(bool(doc, "'a' = 'a' and 'a' != 'b'")).toBe(true);
    expect(bool(doc, "true() = 'x'")).toBe(true);
    expect(bool(doc, "true() = 2")).toBe(true);
    expect(bool(doc, "'a' < 'b'")).toBe(false);
    expect(bool(doc, "'2' > '10'")).toBe(false);
    expect(bool(doc, "1 < 2 < 3")).toBe(true);
    expect(bool(doc, "3 > 2 > 1")).toBe(false);
    expect(bool(doc, "0 div 0 = 0 div 0")).toBe(false);
    expect(bool(doc, "0 div 0 != 0 div 0")).toBe(true);
    expect(bool(doc, "1 or //no/such/thing/ever")).toBe(true);
  });

  test("results convert to the requested type", () => {
    expect(num(doc, "//book[1]/@price")).toBe(10.5);
    expect(num(doc, "'  42 '")).toBe(42);
    expect(num(doc, "'4 2'")).toBeNaN();
    expect(num(doc, "true()")).toBe(1);
    expect(str(doc, "//title")).toBe("Alpha");
    expect(str(doc, "//nothing")).toBe("");
    expect(str(doc, "1 = 1")).toBe("true");
    expect(bool(doc, "//title")).toBe(true);
    expect(bool(doc, "''")).toBe(false);
    expect(bool(doc, "'false'")).toBe(true);
    expect(bool(doc, "0")).toBe(false);
    expect(bool(doc, "0 div 0")).toBe(false);
    expect(num(doc, "sum(//book/@price)")).toBe(35.75);
    expect(num(doc, "sum(//title)")).toBeNaN();
    expect(num(doc, "count(//book) * 2 - 1")).toBe(5);
    expect(num(doc, "string-length()", first(doc, "//title"))).toBe(5);
    expect(num(doc, "number()", first(doc, "//book/@year"))).toBe(1999);
  });

  test("number formatting", () => {
    const cases: [string, string][] = [
      ["0", "0"],
      ["-0", "0"],
      ["0 div 0", "NaN"],
      ["1 div 0", "Infinity"],
      ["-1 div 0", "-Infinity"],
      ["1.0", "1"],
      ["-1.50", "-1.5"],
      [".5", "0.5"],
      ["5.", "5"],
      ["1 div 3", "0.3333333333333333"],
      ["0.1 + 0.2", "0.30000000000000004"],
      ["1000000 * 1000000 * 1000000 * 1000", "1000000000000000000000"],
      ["123456789012345678901234567890", "123456789012345680000000000000"],
      ["0.000000001", "0.000000001"],
      ["1 div 4000000", "0.00000025"],
      ["-0.00000015", "-0.00000015"],
      ["2 * 3.5", "7"],
      ["7 mod 3", "1"],
      ["-7 mod 3", "-1"],
      ["7 mod -3", "1"],
      ["6.5 mod 2", "0.5"],
      ["5 mod 0", "NaN"],
      ["floor(-1.5)", "-2"],
      ["ceiling(-1.5)", "-1"],
      ["round(-1.5)", "-1"],
      ["round(1.5)", "2"],
      ["round(0.49999999999999994)", "0"],
      ["round(0 div 0)", "NaN"],
      ["- - 3", "3"],
      ["-(2 + 3)", "-5"],
      ["3-2", "1"],
      ["number('0012.500')", "12.5"],
      ["number('-.5')", "-0.5"],
      ["number('1e5')", "NaN"],
      ["number('0x10')", "NaN"],
      ["number('Infinity')", "NaN"],
      ["number(' ')", "NaN"],
      ["number(//book[3]/@price) * 4", "21"],
    ];
    for (const [expression, expected] of cases) expect([expression, str(doc, `string(${expression})`)]).toEqual([expression, expected]);
  });

  test("string functions", () => {
    expect(str(doc, "concat(//book[1]/title, '-', 2, '-', 1 = 1)")).toBe("Alpha-2-true");
    expect(str(doc, "substring('12345', 2, 3)")).toBe("234");
    expect(str(doc, "substring('12345', 1.5, 2.6)")).toBe("234");
    expect(str(doc, "substring('12345', 0)")).toBe("12345");
    expect(str(doc, "substring('12345', -1 div 0)")).toBe("12345");
    expect(str(doc, "substring('12345', 2, 1 div 0)")).toBe("2345");
    expect(str(doc, "substring('12345', 0 div 0)")).toBe("");
    expect(str(doc, "substring('a\u{1F600}b', 2, 1)")).toBe("\u{1F600}");
    expect(num(doc, "string-length('a\u{1F600}b')")).toBe(3);
    expect(str(doc, "substring-before('a=b=c', '=')")).toBe("a");
    expect(str(doc, "substring-after('a=b=c', '=')")).toBe("b=c");
    expect(str(doc, "substring-before('abc', '')")).toBe("");
    expect(str(doc, "substring-after('abc', '')")).toBe("abc");
    expect(str(doc, "translate('The quick fox', 'abcdefghijklmnopqrstuvwxyz ', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ')")).toBe("THEQUICKFOX");
    expect(str(doc, "translate('aabb', 'aa', 'xy')")).toBe("xxbb");
    expect(str(doc, "normalize-space('  a \t b\n\nc  ')")).toBe("a b c");
    expect(str(doc, "normalize-space(/library/book[2])")).toBe("BetaBobCy");
    expect(bool(doc, "starts-with(//title, 'Al') and contains(//title, 'ph') and not(starts-with('', 'a')) and contains('a', '')")).toBe(true);
  });
});

describe("HTML documents", () => {
  const doc = html(`<!DOCTYPE html><body><DIV ID="a" Data-X="1"><p class="k">one</p><P>two</P></DIV>
    <svg viewBox="0 0 1 1"><foreignObject><p>three</p></foreignObject><linearGradient id="lg"/></svg></body>`);

  test("unprefixed names match HTML elements case-insensitively", () => {
    expect(nodes(doc, "//p").length).toBe(3);
    expect(nodes(doc, "//P").length).toBe(3);
    expect(nodes(doc, "/HTML/Body/div/p").length).toBe(2);
    expect(str(doc, "name(//DIV)")).toBe("div");
  });

  test("foreign elements need a prefix and keep their case", () => {
    expect(nodes(doc, "//svg").length).toBe(0);
    expect(nodes(doc, "//s:svg").length).toBe(1);
    expect(nodes(doc, "//s:linearGradient").length).toBe(1);
    expect(nodes(doc, "//s:lineargradient").length).toBe(0);
    expect(nodes(doc, "//lineargradient").length).toBe(0);
    expect(nodes(doc, "//s:foreignObject/p").length).toBe(1);
    expect(nodes(doc, "//h:p", doc, () => "http://www.w3.org/1999/xhtml").length).toBe(3);
  });

  test("attribute names are lowercased on HTML elements only", () => {
    expect(str(doc, "//div/@ID")).toBe("a");
    expect(str(doc, "//div/@data-X")).toBe("1");
    expect(nodes(doc, "//s:svg/@viewBox").length).toBe(1);
    expect(nodes(doc, "//s:svg/@viewbox").length).toBe(0);
    expect(nodes(doc, "//*[@CLASS='k']").length).toBe(1);
  });

  test("an XML document holding XHTML does not get the HTML rules", () => {
    const xhtml = xml('<html xmlns="http://www.w3.org/1999/xhtml"><body><p>x</p></body></html>');
    expect(nodes(xhtml, "//p").length).toBe(0);
    expect(nodes(xhtml, "//h:p", xhtml, () => "http://www.w3.org/1999/xhtml").length).toBe(1);
    // The context node's document decides, not the document evaluate() is called on.
    expect(nodes(xhtml, "//p", doc).length).toBe(3);
    expect(nodes(doc, "//p", xhtml).length).toBe(0);
  });
});

describe("XPathResult", () => {
  const doc = xml(BOOKS);

  test("constants live on the interface and its instances", () => {
    expect(XPathResult.ANY_TYPE).toBe(0);
    expect(XPathResult.FIRST_ORDERED_NODE_TYPE).toBe(9);
    const result = evaluate(doc, "1", doc, XPathResult.ANY_TYPE);
    expect(Reflect.get(result, "ORDERED_NODE_SNAPSHOT_TYPE")).toBe(7);
    expect(() => Reflect.construct(XPathResult, [])).toThrow(TypeError);
    expect(String(result)).toBe("[object XPathResult]");
  });

  test("ANY_TYPE takes the type of the expression", () => {
    expect(evaluate(doc, "1 + 1", doc, 0).resultType).toBe(XPathResult.NUMBER_TYPE);
    expect(evaluate(doc, "'s'", doc, 0).resultType).toBe(XPathResult.STRING_TYPE);
    expect(evaluate(doc, "1 = 1", doc, 0).resultType).toBe(XPathResult.BOOLEAN_TYPE);
    expect(evaluate(doc, "//book", doc, 0).resultType).toBe(XPathResult.UNORDERED_NODE_ITERATOR_TYPE);
  });

  test("accessors of another type throw TypeError", () => {
    const number = evaluate(doc, "1", doc, XPathResult.NUMBER_TYPE);
    expect(number.numberValue).toBe(1);
    expect(() => number.stringValue).toThrow(TypeError);
    expect(() => number.booleanValue).toThrow(TypeError);
    expect(() => number.singleNodeValue).toThrow(TypeError);
    expect(() => number.snapshotLength).toThrow(TypeError);
    expect(() => number.snapshotItem(0)).toThrow(TypeError);
    expect(() => number.iterateNext()).toThrow(TypeError);
    expect(number.invalidIteratorState).toBe(false);
    const snapshot = evaluate(doc, "//book", doc, XPathResult.UNORDERED_NODE_SNAPSHOT_TYPE);
    expect(() => snapshot.numberValue).toThrow(TypeError);
    expect(() => snapshot.iterateNext()).toThrow(TypeError);
    expect(() => snapshot.singleNodeValue).toThrow(TypeError);
    expect(snapshot.snapshotLength).toBe(3);
    expect(snapshot.snapshotItem(3)).toBeNull();
    expect(snapshot.snapshotItem(-1)).toBeNull();
  });

  test("a node-set type from a scalar expression throws TypeError", () => {
    for (const type of [4, 5, 6, 7, 8, 9]) expect(() => doc.evaluate("count(//book)", doc, null, type)).toThrow(TypeError);
    expect(() => doc.evaluate("1", doc, null, 10)).toThrow(expect.objectContaining({ name: "NotSupportedError" }));
  });

  test("single node results", () => {
    expect(str(doc, "string(@id)", first(doc, "//book[@year > 2000]"))).toBe("b2");
    expect(evaluate(doc, "//nothing", doc, XPathResult.ANY_UNORDERED_NODE_TYPE).singleNodeValue).toBeNull();
    expect(evaluate(doc, "//magazine | //book", doc, XPathResult.FIRST_ORDERED_NODE_TYPE).singleNodeValue).toBe(first(doc, "//book"));
  });

  test("an iterator is invalidated by a mutation, a snapshot is not", () => {
    const own = xml(BOOKS);
    const iterator = evaluate(own, "//book", own, XPathResult.ORDERED_NODE_ITERATOR_TYPE);
    const snapshot = evaluate(own, "//book", own, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE);
    expect(iterator.iterateNext()).toBe(snapshot.snapshotItem(0));
    expect(iterator.invalidIteratorState).toBe(false);
    own.documentElement!.appendChild(own.createElement("book"));
    expect(iterator.invalidIteratorState).toBe(true);
    expect(() => iterator.iterateNext()).toThrow(expect.objectContaining({ name: "InvalidStateError" }));
    expect(snapshot.invalidIteratorState).toBe(false);
    expect(snapshot.snapshotLength).toBe(3);
    const again = evaluate(own, "//book", own, XPathResult.ORDERED_NODE_ITERATOR_TYPE);
    let count = 0;
    while (again.iterateNext() !== null) count++;
    expect(count).toBe(4);
    expect(again.iterateNext()).toBeNull();
  });

  test("a result object passed in is reused", () => {
    const before = evaluate(doc, "//book", doc, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE);
    const after = doc.evaluate("count(//book)", doc, null, XPathResult.ANY_TYPE, before);
    expect(after).toBe(before);
    expect(before.resultType).toBe(XPathResult.NUMBER_TYPE);
    expect(before.numberValue).toBe(3);
  });
});

describe("XPathEvaluator and XPathExpression", () => {
  const doc = xml(BOOKS);

  test("an evaluator works on any document", () => {
    const evaluator = new XPathEvaluator();
    expect(evaluator.evaluate("count(//book)", doc, null, XPathResult.NUMBER_TYPE).numberValue).toBe(3);
    expect(evaluator.createNSResolver(doc)).toBe(doc);
    const expression = evaluator.createExpression("title");
    const titles = doc.querySelectorAll("book, magazine");
    expect(Array.from(titles, (el) => expression.evaluate(el, XPathResult.STRING_TYPE).stringValue)).toEqual(["Alpha", "Beta", "Gamma", "Delta"]);
    expect(() => Reflect.construct(XPathExpression, [])).toThrow(TypeError);
    expect(() => Reflect.apply(expression.evaluate, expression, [null])).toThrow(TypeError);
  });

  test("syntax errors are SyntaxError DOMExceptions", () => {
    const bad = [
      "",
      "//",
      "a[",
      "a b",
      "foo()",
      "count()",
      "count(1)",
      "1/a",
      "(1)[1]",
      "1 | a",
      "$x",
      "bogus::a",
      "'open",
      "a:",
      "a::b",
      ".[1]",
      "!",
      " a",
      "x:y()",
      "//s:a[",
    ];
    for (const expression of bad) {
      expect(() => doc.evaluate(expression, doc, resolver)).toThrow(expect.objectContaining({ name: "SyntaxError" }));
      expect(() => doc.createExpression(expression, resolver)).toThrow(DOMException);
    }
  });

  test("lexical corner cases", () => {
    expect(num(doc, "count(//*[self::book or self::magazine])")).toBe(4);
    expect(num(doc, "count(/library/*)*2")).toBe(8);
    expect(num(doc, "count( / library / child :: book [ 1 ] / @ id )")).toBe(1);
    expect(num(doc, "4 div 2 mod 2")).toBe(0);
    expect(num(doc, "count(/library/book/title|/library/book/author)")).toBe(6);
    const odd = xml("<div><mod/><and or='1'/><text/><node-x/><a.b-c/></div>");
    expect(num(odd, "count(div/mod | div/and[@or] | div/text | div/node-x | div/a.b-c)")).toBe(5);
    expect(num(odd, "count(div/*) div count(div/and) mod 2")).toBe(1);
    expect(num(odd, "count(/div/text) + count(/div/text())")).toBe(1);
  });
});

describe("large and deep documents", () => {
  test("a very deep tree does not exhaust the stack", () => {
    const doc = xml("<r/>");
    const depth = 100_000;
    const leaf = doc.createElement("d");
    leaf.textContent = "bottom";
    // Built from the bottom up: each insertion is into a parentless node.
    let top = leaf;
    for (let i = 1; i < depth; i++) {
      const parent = doc.createElement("d");
      parent.appendChild(top);
      top = parent;
    }
    doc.documentElement!.appendChild(top);
    expect(num(doc, "count(//d)")).toBe(depth);
    expect(num(doc, "count(//node())")).toBe(depth + 2);
    expect(num(doc, "count(ancestor::*)", leaf)).toBe(depth);
    expect(num(doc, "count(ancestor-or-self::d[1]/preceding::node())", leaf)).toBe(0);
    expect(num(doc, "count(/r/following::node())")).toBe(0);
    expect(str(doc, "/")).toBe("bottom");
    expect(num(doc, "count(//d[not(d)]/text() | /r | //d[last()])")).toBe(depth + 2);
  });

  test("a wide tree stays in document order", () => {
    const doc = xml(`<r>${Array.from({ length: 5000 }, (_, i) => `<i n="${i}"><j/></i>`).join("")}</r>`);
    expect(num(doc, "count(//j/..)")).toBe(5000);
    expect(str(doc, "(//j/parent::i/@n)[last()]")).toBe("4999");
    expect(str(doc, "(//i[@n mod 1000 = 0]/j/preceding::i[1]/@n)[last()]")).toBe("3999");
    expect(num(doc, "count(//i[position() mod 2 = 1]/following-sibling::i[1])")).toBe(2500);
    expect(() => doc.evaluate(`${"(".repeat(5000)}1${")".repeat(5000)}`, doc)).toThrow(expect.objectContaining({ name: "SyntaxError" }));
    expect(num(doc, `1${" + 1".repeat(50_000)}`)).toBe(50_001);
  });
});
