// Runs web-platform-tests against this package and compares against test/wpt/expectations.json.
//
//   bun test/wpt/run.ts                 check every in-scope test against the expectations
//   bun test/wpt/run.ts --update        rewrite the expectations from this run
//   bun test/wpt/run.ts dom/nodes       limit to paths with this prefix (repeatable)
//   bun test/wpt/run.ts -v dom/nodes/Node-appendChild.html    print each failing subtest

import path from "node:path";
import os from "node:os";
import { Glob } from "bun";
import { INCLUDE, KNOWN, SKIP } from "./scope.ts";

const ROOT = path.resolve(import.meta.dir, "../..");
const WPT = path.join(ROOT, "vendor/wpt");
const EXPECTATIONS = path.join(import.meta.dir, "expectations.json");

const args = process.argv.slice(2);
const update = args.includes("--update");
const verbose = args.includes("-v");
// --json <file>: also write each file's pass and total counts, for comparing implementations.
const jsonAt = args.indexOf("--json");
const jsonOut = jsonAt >= 0 ? args[jsonAt + 1] : undefined;
const filters = args.filter((a, i) => !a.startsWith("-") && i !== jsonAt + 1);

interface Result {
  status: string;
  message: string | null;
  tests: { name: string; status: string; message: string | null }[];
}
/** Per file: the harness status when not OK, and the names of subtests that do not pass. */
interface Expectation {
  status?: string;
  fail?: string[];
}

function skipReason(rel: string): string | undefined {
  for (const [prefix, reason] of Object.entries(SKIP)) if (rel === prefix || rel.startsWith(prefix)) return reason;
  return undefined;
}

async function discover(): Promise<string[]> {
  const files: string[] = [];
  for (const dir of INCLUDE) {
    for await (const f of new Glob("**/*.{html,htm,xhtml,xht,svg,any.js,window.js}").scan({ cwd: path.join(WPT, dir) })) {
      const rel = `${dir}/${f}`;
      if (/(^|\/)(resources|support|tools|reference)\//.test(rel) || /-ref\.(html|xhtml|svg)$/.test(rel) || /\.(tentative|https|sub)\./.test(rel)) continue;
      // Only testharness tests: the page must load the harness.
      if (!/\.js$/.test(rel) && !(await Bun.file(path.join(WPT, rel)).text()).includes("testharness.js")) continue;
      files.push(rel);
    }
  }
  return files.sort();
}

async function runOne(rel: string): Promise<Result> {
  const resultFile = path.join(os.tmpdir(), `wpt-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
  const proc = Bun.spawn(["bun", path.join(import.meta.dir, "run-one.ts"), rel, resultFile], { stdout: "pipe", stderr: "pipe", cwd: ROOT });
  const timer = setTimeout(() => proc.kill(), 30_000);
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  await proc.exited;
  clearTimeout(timer);
  const file = Bun.file(resultFile);
  if (!(await file.exists())) {
    return { status: proc.signalCode !== null ? "TIMEOUT" : "CRASH", message: stderr.trim().split("\n").slice(-6).join("\n") || stdout.slice(-400), tests: [] };
  }
  const result = (await file.json()) as Result;
  await file.delete();
  return result;
}

const all = await discover();
const selected = all.filter((f) => filters.length === 0 || filters.some((p) => f.startsWith(p)));
const runnable = selected.filter((f) => skipReason(f) === undefined);
const results = new Map<string, Result>();
let next = 0;
await Promise.all(
  Array.from({ length: Math.max(2, os.availableParallelism() - 2) }, async () => {
    while (next < runnable.length) {
      const rel = runnable[next++]!;
      results.set(rel, await runOne(rel));
    }
  }),
);

const expected: Record<string, Expectation> = (await Bun.file(EXPECTATIONS).exists()) ? await Bun.file(EXPECTATIONS).json() : {};
const actual: Record<string, Expectation> = {};
let pass = 0;
let fail = 0;
let fullyPassing = 0;
const byDir = new Map<string, [number, number]>();
const regressions: string[] = [];
const fixes: string[] = [];

for (const rel of runnable) {
  const r = results.get(rel)!;
  const failing = r.tests.filter((t) => t.status !== "PASS");
  const e: Expectation = {};
  if (r.status !== "OK") e.status = r.status;
  if (failing.length > 0) e.fail = failing.map((t) => t.name).sort();
  if (e.status !== undefined || e.fail !== undefined) actual[rel] = e;
  else fullyPassing++;
  const p = r.tests.length - failing.length;
  // A file that produced no subtests at all counts as one failure.
  const f = failing.length + (r.tests.length === 0 ? 1 : 0);
  pass += p;
  fail += f;
  const parts = rel.split("/");
  const dir = parts.slice(0, Math.min(2, parts.length - 1)).join("/");
  const d = byDir.get(dir) ?? [0, 0];
  byDir.set(dir, [d[0] + p, d[1] + f]);

  const was = expected[rel] ?? {};
  const wasFail = new Set(was.fail ?? []);
  const nowFail = new Set(e.fail ?? []);
  if ((e.status ?? "OK") !== (was.status ?? "OK"))
    (e.status === undefined ? fixes : regressions).push(
      `${rel}: harness ${was.status ?? "OK"} -> ${e.status ?? "OK"}${r.message ? `\n      ${r.message.split("\n")[0]}` : ""}`,
    );
  for (const t of r.tests) {
    if (t.status !== "PASS" && !wasFail.has(t.name) && was.status === undefined)
      regressions.push(`${rel}: ${t.name}\n      ${(t.message ?? "").split("\n")[0]}`);
  }
  for (const name of wasFail) if (!nowFail.has(name) && r.tests.some((t) => t.name === name)) fixes.push(`${rel}: ${name}`);
  if (verbose) {
    if (r.status !== "OK") console.log(`${rel}: harness ${r.status}: ${r.message}`);
    for (const t of failing) console.log(`${rel}: ${t.status} ${t.name}\n      ${(t.message ?? "").split("\n")[0]}`);
  }
}

if (jsonOut !== undefined) {
  const perFile = Object.fromEntries(
    runnable.map((rel) => [rel, { pass: results.get(rel)!.tests.filter((t) => t.status === "PASS").length, total: results.get(rel)!.tests.length }]),
  );
  await Bun.write(jsonOut, JSON.stringify({ files: perFile, skipped: selected.filter((f) => skipReason(f) !== undefined) }));
}

console.log("\nSubtests by directory (pass / total):");
for (const [dir, [p, f]] of [...byDir].sort())
  console.log(`  ${dir.padEnd(34)} ${String(p).padStart(6)} / ${String(p + f).padEnd(6)} ${((100 * p) / Math.max(1, p + f)).toFixed(1)}%`);
console.log(`\n${runnable.length} files run (${fullyPassing} fully passing), ${selected.length - runnable.length} skipped as out of scope.`);
console.log(`${pass} of ${pass + fail} subtests pass (${((100 * pass) / Math.max(1, pass + fail)).toFixed(2)}%).`);

if (update) {
  // Keep expectations for files outside this run's filter.
  const merged = Object.fromEntries(Object.entries(expected).filter(([rel]) => skipReason(rel) === undefined && all.includes(rel)));
  for (const rel of runnable) {
    if (actual[rel] !== undefined) merged[rel] = actual[rel];
    else delete merged[rel];
  }
  const sorted = Object.fromEntries(Object.entries(merged).sort(([a], [b]) => (a < b ? -1 : 1)));
  await Bun.write(EXPECTATIONS, `${JSON.stringify(sorted, null, 1)}\n`);
  console.log(`Wrote ${Object.keys(sorted).length} expectations.`);
} else {
  const untriaged = Object.keys(actual).filter((rel) => KNOWN[rel] === undefined);
  if (untriaged.length > 0) {
    console.log(`\n${untriaged.length} failing files have no reason in scope.ts:\n  ${untriaged.join("\n  ")}`);
    process.exitCode = 1;
  }
  if (fixes.length > 0) console.log(`\n${fixes.length} expected failures now pass (run with --update):\n  ${fixes.slice(0, 40).join("\n  ")}`);
  if (regressions.length > 0) {
    console.log(`\n${regressions.length} unexpected failures:\n  ${regressions.slice(0, 80).join("\n  ")}`);
    process.exit(1);
  }
}
