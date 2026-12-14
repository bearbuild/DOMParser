// The html5lib tree-construction tests (as carried by web-platform-tests) run through
// DOMParser and innerHTML. DOMParser parses with scripting disabled, so "#script-on"
// cases do not apply.

import path from "node:path";
import { Glob } from "bun";
import { DOMParser } from "../../lib/index.ts";
import type { Element } from "../../lib/element.ts";
import type { Node } from "../../lib/node.ts";
import type { DocumentType } from "../../lib/document.ts";

export const DIR = path.resolve(import.meta.dir, "../../vendor/wpt/html/syntax/parsing/resources");

export interface Case {
  file: string;
  index: number;
  data: string;
  fragment: string | null;
  scriptOn: boolean;
  expected: string;
}

export function parseDat(file: string, text: string): Case[] {
  const cases: Case[] = [];
  const lines = text.split("\n");
  let i = 0;
  let index = 0;
  while (i < lines.length) {
    if (lines[i] !== "#data") {
      i++;
      continue;
    }
    const sections: Record<string, string[]> = {};
    let current = "";
    for (; i < lines.length; i++) {
      const line = lines[i]!;
      if (line === "#data" && current !== "") break;
      if (/^#(data|errors|new-errors|document-fragment|document|script-off|script-on|description)$/.test(line)) {
        current = line.slice(1);
        sections[current] = [];
      } else {
        sections[current]!.push(line);
      }
    }
    const document = sections.document ?? [];
    while (document.length > 0 && document[document.length - 1] === "") document.pop();
    cases.push({
      file,
      index: index++,
      data: sections.data!.join("\n"),
      fragment: sections["document-fragment"]?.[0] ?? null,
      scriptOn: "script-on" in sections,
      expected: document.join("\n"),
    });
  }
  return cases;
}

const NS_PREFIX: Record<string, string> = {
  "http://www.w3.org/2000/svg": "svg ",
  "http://www.w3.org/1998/Math/MathML": "math ",
  "http://www.w3.org/1999/xlink": "xlink ",
  "http://www.w3.org/XML/1998/namespace": "xml ",
  "http://www.w3.org/2000/xmlns/": "xmlns ",
};

/** The html5lib tree dump format. */
export function dump(node: Node, depth = 0, out: string[] = []): string[] {
  const pad = `| ${"  ".repeat(depth)}`;
  for (const child of node.childNodes) {
    switch (child.nodeType) {
      case 10: {
        const d = child as DocumentType;
        out.push(d.publicId !== "" || d.systemId !== "" ? `${pad}<!DOCTYPE ${d.name} "${d.publicId}" "${d.systemId}">` : `${pad}<!DOCTYPE ${d.name}>`);
        break;
      }
      case 8:
        out.push(`${pad}<!-- ${child.nodeValue} -->`);
        break;
      case 3:
        out.push(`${pad}"${child.nodeValue}"`);
        break;
      case 1: {
        const el = child as Element;
        out.push(`${pad}<${NS_PREFIX[el.namespaceURI ?? ""] ?? ""}${el.localName}>`);
        const attrs = Array.from(el.attributes, (a) => [`${NS_PREFIX[a.namespaceURI ?? ""] ?? ""}${a.localName}`, a.value] as const);
        attrs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
        for (const [name, value] of attrs) out.push(`${pad}  ${name}="${value}"`);
        if (el.namespaceURI === "http://www.w3.org/1999/xhtml" && el.localName === "template") {
          out.push(`${pad}  content`);
          dump((el as unknown as { content: Node }).content, depth + 2, out);
        }
        dump(el, depth + 1, out);
        break;
      }
    }
  }
  return out;
}

export function runCase(c: Case): string {
  const parser = new DOMParser();
  if (c.fragment === null) return dump(parser.parseFromString(c.data, "text/html")).join("\n");
  const doc = parser.parseFromString("<!DOCTYPE html>", "text/html");
  const [first, second] = c.fragment.split(" ");
  const context =
    second === undefined
      ? doc.createElement(first!)
      : doc.createElementNS(first === "svg" ? "http://www.w3.org/2000/svg" : "http://www.w3.org/1998/Math/MathML", second);
  context.innerHTML = c.data;
  const root =
    context.localName === "template" && context.namespaceURI === "http://www.w3.org/1999/xhtml" ? (context as unknown as { content: Node }).content : context;
  return dump(root).join("\n");
}

export async function loadCases(): Promise<Case[]> {
  const cases: Case[] = [];
  const files: string[] = [];
  for await (const f of new Glob("*.dat").scan({ cwd: DIR })) files.push(f);
  for (const f of files.sort()) cases.push(...parseDat(f, await Bun.file(path.join(DIR, f)).text()));
  return cases.filter((c) => !c.scriptOn);
}

if (import.meta.main) {
  const cases = await loadCases();
  let pass = 0;
  const failed: string[] = [];
  for (const c of cases) {
    let actual: string;
    try {
      actual = runCase(c);
    } catch (e) {
      actual = `threw ${e}`;
    }
    if (actual === c.expected) {
      pass++;
      continue;
    }
    failed.push(`${c.file}#${c.index}`);
    if (process.argv.includes("-v"))
      console.log(
        `${c.file}#${c.index}${c.fragment ? ` (fragment: ${c.fragment})` : ""}\n  data: ${JSON.stringify(c.data.slice(0, 200))}\n--- expected\n${c.expected}\n--- actual\n${actual}\n`,
      );
  }
  console.log(`${pass} of ${cases.length} pass`);
  if (process.argv.includes("--ids")) console.log(JSON.stringify(failed));
}
