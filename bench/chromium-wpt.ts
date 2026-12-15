// Runs the same web-platform-tests files in headless Chromium, served from the local
// checkout, and writes each file's pass and total counts.
//
//   CHROMIUM=/path/to/chrome bun bench/chromium-wpt.ts out.json

import path from "node:path";
import { Glob } from "bun";
import { chromium } from "playwright-core";
import { INCLUDE } from "../test/wpt/scope.ts";

const WPT = path.resolve(import.meta.dir, "../vendor/wpt");
const TYPES: Record<string, string> = {
  html: "text/html",
  htm: "text/html",
  xhtml: "application/xhtml+xml",
  xht: "application/xhtml+xml",
  xml: "application/xml",
  svg: "image/svg+xml",
  js: "text/javascript",
  css: "text/css",
};

// Results are read from the page: the harness's report script is replaced by one that stores them.
const REPORT = `add_completion_callback((tests, status) => { window.__wpt = { status: status.status, tests: tests.map((t) => t.status) }; });`;

const server = Bun.serve({
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    const pathname = decodeURIComponent(url.pathname);
    if (pathname === "/resources/testharnessreport.js") return new Response(REPORT, { headers: { "content-type": "text/javascript" } });
    // *.any.js and *.window.js run in a generated page that loads their META scripts first.
    const generated = /^(.*)\.(any|window)\.html$/.exec(pathname);
    if (generated !== null) {
      const script = `${generated[1]}.${generated[2]}.js`;
      const source = await Bun.file(path.join(WPT, script)).text();
      const meta = [...source.matchAll(/^\/\/\s*META:\s*script=(.+)$/gm)].map((m) => `<script src="${m[1]!.trim()}"></script>`).join("");
      const page = `<!doctype html><meta charset=utf-8><script src="/resources/testharness.js"></script><script src="/resources/testharnessreport.js"></script>${meta}<div id=log></div><script src="${path.basename(script)}"></script>`;
      return new Response(page, { headers: { "content-type": "text/html" } });
    }
    const file = Bun.file(path.join(WPT, pathname));
    if (!(await file.exists())) return new Response("not found", { status: 404 });
    return new Response(file, { headers: { "content-type": TYPES[pathname.split(".").pop() ?? ""] ?? "application/octet-stream" } });
  },
});

const files: string[] = [];
for (const dir of INCLUDE) {
  for await (const f of new Glob("**/*.{html,htm,xhtml,xht,svg,any.js,window.js}").scan({ cwd: path.join(WPT, dir) })) {
    const rel = `${dir}/${f}`;
    if (/(^|\/)(resources|support|tools|reference)\//.test(rel) || /-ref\.(html|xhtml|svg)$/.test(rel) || /\.(tentative|https|sub)\./.test(rel)) continue;
    if (!/\.js$/.test(rel) && !(await Bun.file(path.join(WPT, rel)).text()).includes("testharness.js")) continue;
    files.push(rel);
  }
}
files.sort();

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? undefined, args: ["--no-sandbox"] });
const out: Record<string, { pass: number; total: number }> = {};
let next = 0;
await Promise.all(
  Array.from({ length: 8 }, async () => {
    while (next < files.length) {
      const rel = files[next++]!;
      const page = await browser.newPage();
      try {
        await page.goto(`http://localhost:${server.port}/${rel.replace(/\.(any|window)\.js$/, ".$1.html")}`, { timeout: 30_000 }).catch(() => {});
        const result = (await page.waitForFunction("window.__wpt", undefined, { timeout: 30_000 }).then((h) => h.jsonValue())) as { tests: number[] };
        out[rel] = { pass: result.tests.filter((s) => s === 0).length, total: result.tests.length };
      } catch {
        out[rel] = { pass: 0, total: 0 };
      } finally {
        await page.close().catch(() => {});
      }
    }
  }),
);
await browser.close();
server.stop(true);
await Bun.write(process.argv[2] ?? "chromium-wpt.json", JSON.stringify({ version: browser.version(), files: out }));
const pass = Object.values(out).reduce((n, r) => n + r.pass, 0);
const total = Object.values(out).reduce((n, r) => n + r.total, 0);
console.log(
  `Chromium ${browser.version()}: ${pass} of ${total} subtests in ${files.length} files; ${Object.values(out).filter((r) => r.total === 0).length} files gave no result`,
);
