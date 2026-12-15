// One set of operations, run by one function, against three implementations on the same
// machine: this package and @xmldom/xmldom in Bun, and Chromium's own DOMParser in a page.
//
//   bun bench/chromium.ts [megabytes=20]

import { chromium } from "playwright-core";
import { DOMParser as Ours, XMLSerializer as OurSerializer, XPathResult as OurXPathResult } from "../lib/index.ts";

const megabytes = Number(process.argv[2] ?? 20);

/** Runs in either environment: everything it needs is passed in or is a web-standard global. */
function run(target: number, Parser: typeof DOMParser, Serializer: typeof XMLSerializer, SNAPSHOT: number): Record<string, number> {
  const parts = [
    '<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10000 10000">\n',
  ];
  let size = parts[0]!.length;
  for (let i = 0; size < target; i++) {
    const g = `  <g id="layer-${i}" class="layer ${i % 3 === 0 ? "wall" : "door"}" transform="translate(${i},${i * 2})">\n    <path d="M ${i} 0 L 100.5 200.25 L 300 400 C 1 2 3 4 5 6 Z" stroke="#333" stroke-width="0.5" fill="none"/>\n    <line x1="0" y1="0" x2="${i}" y2="10" class="dim"/>\n    <text x="10" y="20" font-size="12">Label &amp; text ${i}</text>\n    <use xlink:href="#sym${i % 7}" x="1" y="2"/>\n  </g>\n`;
    parts.push(g);
    size += g.length;
  }
  parts.push("</svg>\n");
  const source = parts.join("");

  const out: Record<string, number> = {};
  // NaN marks an operation the implementation does not have.
  const time = (name: string, f: () => unknown) => {
    const start = performance.now();
    try {
      f();
      out[name] = performance.now() - start;
    } catch {
      out[name] = Number.NaN;
    }
  };
  let doc!: Document;
  // As generic XML first: Chromium builds full SVG elements for image/svg+xml, which costs it more.
  time("parse as application/xml", () => new Parser().parseFromString(source, "application/xml"));
  time("parse as image/svg+xml", () => (doc = new Parser().parseFromString(source, "image/svg+xml")));
  time("getElementsByTagName('path').length", () => doc.getElementsByTagName("path").length);
  time("querySelectorAll('g.wall > path[stroke]')", () => doc.querySelectorAll("g.wall > path[stroke]").length);
  time("walk every node (firstChild/nextSibling)", () => {
    const walk = (node: Node): number => {
      let count = 0;
      for (let child = node.firstChild; child !== null; child = child.nextSibling) {
        count++;
        if (child.nodeType === 1) count += walk(child);
      }
      return count;
    };
    return walk(doc.documentElement);
  });
  time("getAttribute('class') on every <g>", () => {
    const all = doc.getElementsByTagName("g");
    let n = 0;
    for (let i = 0; i < all.length; i++) if (all[i]!.getAttribute("class") !== null) n++;
    return n;
  });
  time("getElementById x 100", () => {
    let n = 0;
    for (let i = 0; i < 100; i++) if (doc.getElementById(`layer-${i * 3}`) !== null) n++;
    return n;
  });
  time("XPath //svg:g[contains(@class,'wall')]/svg:path", () => {
    const ns = (p: string | null) => (p === "svg" ? "http://www.w3.org/2000/svg" : null);
    return doc.evaluate("//svg:g[contains(@class,'wall')]/svg:path", doc, ns, SNAPSHOT, null).snapshotLength;
  });
  time("setAttribute on every <path>", () => {
    const paths = doc.querySelectorAll("path");
    for (let i = 0; i < paths.length; i++) paths[i]!.setAttribute("data-seen", "1");
  });
  time("serialize", () => new Serializer().serializeToString(doc).length);
  return out;
}

const RUNS = 5;
const bytes = megabytes * 1e6;

/** The median of each measurement over the runs. */
function median(runs: Record<string, number>[]): Record<string, number> {
  return Object.fromEntries(Object.keys(runs[0]!).map((key) => [key, runs.map((r) => r[key]!).sort((a, b) => a - b)[Math.floor(runs.length / 2)]!]));
}

const ours = median(Array.from({ length: RUNS }, () => run(bytes, Ours as never, OurSerializer as never, OurXPathResult.ORDERED_NODE_SNAPSHOT_TYPE)));

const xmldom = await import("@xmldom/xmldom");
const theirsJs = median(Array.from({ length: RUNS }, () => run(bytes, xmldom.DOMParser as never, xmldom.XMLSerializer as never, 7)));

// CHROMIUM names the browser binary; without it Playwright looks for the one it installed.
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? undefined, args: ["--no-sandbox", "--js-flags=--max-old-space-size=8192"] });
const page = await browser.newPage();
const version = browser.version();
const expression = `(${run.toString()})(${bytes}, DOMParser, XMLSerializer, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE)`;
const chromiumRuns: Record<string, number>[] = [];
for (let i = 0; i < RUNS; i++) chromiumRuns.push((await page.evaluate(expression)) as Record<string, number>);
const theirs = median(chromiumRuns);
await browser.close();

console.log(`Median of ${RUNS} runs on a ${megabytes} MB SVG. Bun ${Bun.version} (this package, @xmldom/xmldom), Chromium ${version}.\n`);
const ms = (n: number) => (Number.isNaN(n) ? "n/a" : `${n.toFixed(0)} ms`).padStart(12);
const width = Math.max(...Object.keys(ours).map((k) => k.length));
console.log(`${"".padEnd(width)}  ${"this package".padStart(12)}  ${"Chromium".padStart(12)}  ${"xmldom".padStart(12)}`);
for (const key of Object.keys(ours)) console.log(`${key.padEnd(width)}  ${ms(ours[key]!)}  ${ms(theirs[key]!)}  ${ms(theirsJs[key]!)}`);
