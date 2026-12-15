// The same operations as bench.ts, run inside headless Chromium with its own DOMParser, next
// to this package on the same machine and the same generated document.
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
  const time = (name: string, f: () => unknown) => {
    const start = performance.now();
    f();
    out[name] = performance.now() - start;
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
  time("getElementById x 10,000", () => {
    let n = 0;
    for (let i = 0; i < 10000; i++) if (doc.getElementById(`layer-${i * 3}`) !== null) n++;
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

const ours = run(megabytes * 1e6, Ours as never, OurSerializer as never, OurXPathResult.ORDERED_NODE_SNAPSHOT_TYPE);

// The Chromium that Playwright already installed on this machine, whatever its revision.
const executablePath = process.env.CHROMIUM ?? undefined;
const browser = await chromium.launch({ executablePath, args: ["--no-sandbox", "--js-flags=--max-old-space-size=8192"] });
const page = await browser.newPage();
const version = browser.version();
const theirs = (await page.evaluate(`(${run.toString()})(${megabytes * 1e6}, DOMParser, XMLSerializer, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE)`)) as Record<
  string,
  number
>;
await browser.close();

console.log(`${megabytes} MB SVG. Bun ${Bun.version} with this package, against Chromium ${version}.\n`);
const width = Math.max(...Object.keys(ours).map((k) => k.length));
console.log(`${"".padEnd(width)}  ${"this package".padStart(12)}  ${"Chromium".padStart(10)}  ratio`);
for (const key of Object.keys(ours)) {
  const a = ours[key]!;
  const b = theirs[key]!;
  console.log(`${key.padEnd(width)}  ${`${a.toFixed(0)} ms`.padStart(12)}  ${`${b.toFixed(0)} ms`.padStart(10)}  ${(a / b).toFixed(2)}x`);
}
