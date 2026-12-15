// The W3C XML Conformance Test Suite (xmlts20130923) run through DOMParser.
//
// A browser's XML parser is non-validating and loads no external entities, so:
//  - "not-wf" documents must yield a parsererror document;
//  - "valid" and "invalid" documents (both well-formed) must parse, and when the suite gives a
//    canonical form for a document that needs no external entity, the tree must serialize to it;
//  - "error" cases (optional errors) and XML 1.1 cases are not applicable.

import path from "node:path";
import { Glob } from "bun";
import { DOMParser } from "../../lib/index.ts";
import type { Document } from "../../lib/document.ts";
import type { Element } from "../../lib/element.ts";
import type { Node } from "../../lib/node.ts";

export const XMLCONF = path.resolve(import.meta.dir, "../../vendor/xmlconf");

export interface Case {
  id: string;
  type: string;
  file: string;
  output: string | null;
  entities: string;
  description: string;
}

export interface Outcome {
  id: string;
  ok: boolean;
  detail: string;
}

const SUITES = [
  "xmltest/xmltest.xml",
  "sun/sun-valid.xml",
  "sun/sun-invalid.xml",
  "sun/sun-not-wf.xml",
  "oasis/oasis.xml",
  "ibm/ibm_oasis_invalid.xml",
  "ibm/ibm_oasis_not-wf.xml",
  "ibm/ibm_oasis_valid.xml",
  "japanese/japanese.xml",
];

/** Every applicable case. The suite's own index files are read with this package's parser. */
export async function loadCases(): Promise<Case[]> {
  const files = [...SUITES];
  for await (const f of new Glob("eduni/{errata-2e,errata-3e,errata-4e,namespaces/1.0,misc}/*.xml").scan({ cwd: XMLCONF })) {
    if (/(errata\de|rmt-ns10|ht-bh)\.xml$/.test(f)) files.push(f);
  }
  const cases: Case[] = [];
  for (const index of files.sort()) {
    const text = await Bun.file(path.join(XMLCONF, index)).text();
    // Some index files are entity fragments with several roots: wrap them.
    const doc = new DOMParser().parseFromString(`<suite>${text.replace(/<\?xml[^?]*\?>/, "").replace(/<!DOCTYPE[^>]*>/, "")}</suite>`, "application/xml");
    if (doc.documentElement!.localName === "parsererror") throw new Error(`cannot read ${index}: ${doc.documentElement!.textContent}`);
    for (const t of doc.getElementsByTagName("TEST") as Iterable<Element>) {
      const version = t.getAttribute("VERSION") ?? "1.0";
      const edition = t.getAttribute("EDITION");
      const recommendation = t.getAttribute("RECOMMENDATION") ?? "XML1.0";
      if (version !== "1.0" || /1\.1/.test(recommendation)) continue;
      if (edition !== null && !edition.split(/\s+/).includes("5")) continue;
      // A suite may sit under a base directory given by an ancestor's xml:base.
      let base = path.dirname(index);
      for (let p: Node | null = t; p !== null; p = p.parentNode) {
        const xmlBase = (p as Element).getAttribute?.("xml:base");
        if (xmlBase) {
          base = path.join(path.dirname(index), xmlBase);
          break;
        }
      }
      const output = t.getAttribute("OUTPUT");
      cases.push({
        id: t.getAttribute("ID")!,
        type: t.getAttribute("TYPE")!,
        file: path.join(base, t.getAttribute("URI")!),
        output: output === null ? null : path.join(base, output),
        entities: t.getAttribute("ENTITIES") ?? "none",
        description: (t.textContent ?? "").trim().replace(/\s+/g, " "),
      });
    }
  }
  return cases;
}

/** James Clark's first canonical form: no declaration, doctype or comments; sorted attributes. */
function canonical(node: Node): string {
  const esc = (s: string) =>
    s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/\t/g, "&#9;")
      .replace(/\n/g, "&#10;")
      .replace(/\r/g, "&#13;");
  switch (node.nodeType) {
    case 9:
      return Array.from(node.childNodes, canonical).join("");
    case 1: {
      const el = node as Element;
      const attrs = Array.from(el.attributes, (a) => a.name).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      return `<${el.tagName}${attrs.map((a) => ` ${a}="${esc(el.getAttribute(a)!)}"`).join("")}>${Array.from(el.childNodes, canonical).join("")}</${el.tagName}>`;
    }
    case 3:
    case 4:
      return esc(node.nodeValue!);
    case 7:
      return `<?${node.nodeName} ${node.nodeValue}?>`;
    default:
      return "";
  }
}

export async function readXml(file: string): Promise<string> {
  const bytes = new Uint8Array(await Bun.file(file).arrayBuffer());
  // DOMParser takes a string: decode as a browser's byte stream decoder would.
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  if (bytes[0] === 0x00 && bytes[1] === 0x3c) return new TextDecoder("utf-16be").decode(bytes);
  if (bytes[0] === 0x3c && bytes[1] === 0x00) return new TextDecoder("utf-16le").decode(bytes);
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 200));
  const declared = /^<\?xml[^>]*encoding\s*=\s*["']([A-Za-z0-9._-]+)["']/.exec(head)?.[1]?.toLowerCase() ?? "utf-8";
  try {
    return new TextDecoder(declared as "utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`cannot decode as ${declared}`);
  }
}

/** The parser under test: anything with a DOMParser-shaped `parseFromString`. */
export type Parse = (source: string) => Document;
const ours: Parse = (source) => new DOMParser().parseFromString(source, "application/xml");

export async function runCase(c: Case, parse: Parse = ours): Promise<Outcome> {
  let source: string;
  try {
    source = await readXml(path.join(XMLCONF, c.file));
  } catch (e) {
    // Undecodable bytes never reach DOMParser: the decoder fails first. Not this parser's case.
    return { id: c.id, ok: c.type === "not-wf", detail: `undecodable input: ${(e as Error).message}` };
  }
  let doc: Document;
  let error: string | null;
  try {
    doc = parse(source);
    error = doc.documentElement?.localName === "parsererror" ? (doc.documentElement.firstChild?.nodeValue ?? "error") : null;
  } catch (e) {
    // Some parsers report a fatal error by throwing.
    return { id: c.id, ok: c.type === "not-wf", detail: `threw: ${(e as Error).message.split("\n")[0]}` };
  }
  if (c.type === "not-wf") {
    // With ENTITIES other than "none" the error may sit in an external entity, which a browser
    // never loads and so cannot see. Accepting those documents is correct here.
    if (error === null && c.entities !== "none") return { id: c.id, ok: true, detail: "not applicable: the error is in an external entity" };
    return { id: c.id, ok: error !== null, detail: error === null ? "accepted a document that is not well-formed" : "" };
  }
  if (error !== null) return { id: c.id, ok: false, detail: `rejected a well-formed document: ${error.split("\n")[0]}` };
  if (c.output !== null && c.entities === "none") {
    // The second canonical form prefixes a doctype listing notations, which the DOM does not expose.
    const expected = (await readXml(path.join(XMLCONF, c.output))).replace(/<!DOCTYPE [^\]]*\]>\n/, "");
    const actual = canonical(doc);
    if (actual !== expected)
      return {
        id: c.id,
        ok: false,
        detail: `canonical form differs:\n  expected ${JSON.stringify(expected.slice(0, 300))}\n  actual   ${JSON.stringify(actual.slice(0, 300))}`,
      };
  }
  return { id: c.id, ok: true, detail: "" };
}

if (import.meta.main) {
  const cases = (await loadCases()).filter((c) => c.type !== "error");
  const failures: (Outcome & { c: Case })[] = [];
  const counts: Record<string, [number, number]> = {};
  for (const c of cases) {
    const o = await runCase(c);
    const n = (counts[c.type] ??= [0, 0]);
    n[o.ok ? 0 : 1]++;
    if (!o.ok) failures.push({ ...o, c });
  }
  for (const f of failures)
    if (process.argv.includes("-v"))
      console.log(`${f.id} [${f.c.type}, entities=${f.c.entities}] ${f.c.file}\n   ${f.c.description.slice(0, 140)}\n   ${f.detail}`);
  for (const [type, [ok, bad]] of Object.entries(counts)) console.log(`${type.padEnd(8)} ${ok} / ${ok + bad}`);
  console.log(`${cases.length - failures.length} of ${cases.length} pass`);
  if (process.argv.includes("--ids")) console.log(JSON.stringify(failures.map((f) => f.id)));
}
