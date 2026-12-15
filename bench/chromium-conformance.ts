// The W3C XML Conformance Test Suite and the html5lib tree-construction tests, run through
// Chromium's own DOMParser with the same cases and pass criteria as test/conformance/.
//
//   CHROMIUM=/path/to/chrome bun bench/chromium-conformance.ts

import path from "node:path";
import { chromium } from "playwright-core";
import * as html5lib from "../test/conformance/html5lib.ts";
import * as xmlconf from "../test/conformance/xmlconf.ts";

interface XmlCase {
  id: string;
  type: string;
  source: string | null;
  expected: string | null;
  entities: string;
}

/** Runs in the page. Mirrors `runCase` in test/conformance/xmlconf.ts. */
function runXml(cases: XmlCase[]): Record<string, [pass: number, total: number]> {
  const esc = (s: string) =>
    s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/\t/g, "&#9;")
      .replace(/\n/g, "&#10;")
      .replace(/\r/g, "&#13;");
  const canonical = (node: Node): string => {
    if (node.nodeType === 9) return Array.from(node.childNodes, canonical).join("");
    if (node.nodeType === 1) {
      const el = node as Element;
      const attrs = Array.from(el.attributes, (a) => a.name).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      return `<${el.tagName}${attrs.map((a) => ` ${a}="${esc(el.getAttribute(a)!)}"`).join("")}>${Array.from(el.childNodes, canonical).join("")}</${el.tagName}>`;
    }
    if (node.nodeType === 3 || node.nodeType === 4) return esc(node.nodeValue!);
    if (node.nodeType === 7) return `<?${node.nodeName} ${node.nodeValue}?>`;
    return "";
  };
  const counts: Record<string, [number, number]> = {};
  for (const c of cases) {
    const n = (counts[c.type] ??= [0, 0]);
    n[1]++;
    let ok: boolean;
    if (c.source === null) {
      ok = c.type === "not-wf";
    } else {
      const doc = new DOMParser().parseFromString(c.source, "application/xml");
      // Chromium leaves what it parsed in place and adds a parsererror element to it.
      const failed = doc.getElementsByTagName("parsererror").length > 0;
      if (c.type === "not-wf") ok = failed || c.entities !== "none";
      else ok = !failed && (c.expected === null || c.entities !== "none" || canonical(doc) === c.expected);
    }
    if (ok) n[0]++;
  }
  return counts;
}

/** Runs in the page. Mirrors `dump` and `runCase` in test/conformance/html5lib.ts. */
function runHtml(cases: { data: string; fragment: string | null; expected: string }[]): number {
  const NS: Record<string, string> = {
    "http://www.w3.org/2000/svg": "svg ",
    "http://www.w3.org/1998/Math/MathML": "math ",
    "http://www.w3.org/1999/xlink": "xlink ",
    "http://www.w3.org/XML/1998/namespace": "xml ",
    "http://www.w3.org/2000/xmlns/": "xmlns ",
  };
  const dump = (node: Node, depth: number, out: string[]): string[] => {
    const pad = `| ${"  ".repeat(depth)}`;
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 10) {
        const d = child as DocumentType;
        out.push(d.publicId !== "" || d.systemId !== "" ? `${pad}<!DOCTYPE ${d.name} "${d.publicId}" "${d.systemId}">` : `${pad}<!DOCTYPE ${d.name}>`);
      } else if (child.nodeType === 8) out.push(`${pad}<!-- ${child.nodeValue} -->`);
      else if (child.nodeType === 7) out.push(`${pad}<?${child.nodeName} ${child.nodeValue}?>`);
      else if (child.nodeType === 3) out.push(`${pad}"${child.nodeValue}"`);
      else if (child.nodeType === 1) {
        const el = child as Element;
        out.push(`${pad}<${NS[el.namespaceURI ?? ""] ?? ""}${el.localName}>`);
        const attrs = Array.from(el.attributes, (a) => [`${NS[a.namespaceURI ?? ""] ?? ""}${a.localName}`, a.value] as const).sort((a, b) =>
          a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
        );
        for (const [name, value] of attrs) out.push(`${pad}  ${name}="${value}"`);
        if (el.namespaceURI === "http://www.w3.org/1999/xhtml" && el.localName === "template") {
          out.push(`${pad}  content`);
          dump((el as HTMLTemplateElement).content, depth + 2, out);
        }
        dump(el, depth + 1, out);
      }
    }
    return out;
  };
  let pass = 0;
  for (const c of cases) {
    let actual: string;
    try {
      if (c.fragment === null) {
        actual = dump(new DOMParser().parseFromString(c.data, "text/html"), 0, []).join("\n");
      } else {
        const doc = new DOMParser().parseFromString("<!DOCTYPE html>", "text/html");
        const [first, second] = c.fragment.split(" ");
        const context =
          second === undefined
            ? doc.createElement(first!)
            : doc.createElementNS(first === "svg" ? "http://www.w3.org/2000/svg" : "http://www.w3.org/1998/Math/MathML", second);
        context.innerHTML = c.data;
        actual = dump(context instanceof HTMLTemplateElement ? context.content : context, 0, []).join("\n");
      }
    } catch (e) {
      actual = `threw ${e}`;
    }
    if (actual === c.expected) pass++;
  }
  return pass;
}

const xmlCases: XmlCase[] = [];
for (const c of (await xmlconf.loadCases()).filter((c) => c.type !== "error")) {
  const source = await xmlconf.readXml(path.join(xmlconf.XMLCONF, c.file)).catch(() => null);
  const expected = c.output === null ? null : (await xmlconf.readXml(path.join(xmlconf.XMLCONF, c.output))).replace(/<!DOCTYPE [^\]]*\]>\n/, "");
  xmlCases.push({ id: c.id, type: c.type, source, expected, entities: c.entities });
}
const htmlCases = (await html5lib.loadCases()).map((c) => ({ data: c.data, fragment: c.fragment, expected: c.expected }));

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? undefined, args: ["--no-sandbox"] });
const page = await browser.newPage();
const xml = (await page.evaluate(`(${runXml.toString()})(${JSON.stringify(xmlCases)})`)) as Record<string, [number, number]>;
const html = (await page.evaluate(`(${runHtml.toString()})(${JSON.stringify(htmlCases)})`)) as number;
console.log(`Chromium ${browser.version()}`);
await browser.close();

const total = Object.values(xml).reduce((n, [p]) => n + p, 0);
console.log(`W3C XML conformance: ${total} of ${xmlCases.length}`);
for (const [type, [p, t]] of Object.entries(xml)) console.log(`  ${type.padEnd(8)} ${p} / ${t}`);
console.log(`html5lib tree construction: ${html} of ${htmlCases.length}`);
