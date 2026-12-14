// Groups failing subtests and harness errors by message, to find the highest-value fixes.
//   bun test/wpt/triage.ts [path prefix]
import path from "node:path";
import os from "node:os";

const ROOT = path.resolve(import.meta.dir, "../..");
const expectations: Record<string, { status?: string; fail?: string[] }> = await Bun.file(path.join(import.meta.dir, "expectations.json")).json();
const prefix = process.argv[2] ?? "";
const files = Object.keys(expectations).filter((f) => f.startsWith(prefix));
const groups = new Map<string, { count: number; files: Set<string> }>();
let next = 0;
await Promise.all(
  Array.from({ length: os.availableParallelism() - 2 }, async () => {
    while (next < files.length) {
      const rel = files[next++]!;
      const resultFile = path.join(os.tmpdir(), `wpt-triage-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
      const proc = Bun.spawn(["bun", path.join(import.meta.dir, "run-one.ts"), rel, resultFile], { stdout: "pipe", stderr: "pipe", cwd: ROOT });
      const timer = setTimeout(() => proc.kill(), 30_000);
      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();
      await proc.exited;
      clearTimeout(timer);
      const file = Bun.file(resultFile);
      const marker = (await file.exists()) ? 0 : -1;
      const add = (message: string) => {
        const key = message
          .replace(/\d+/g, "N")
          .replace(/"[^"]{0,80}"/g, '"…"')
          .slice(0, 150);
        const g = groups.get(key) ?? { count: 0, files: new Set<string>() };
        g.count++;
        g.files.add(rel);
        groups.set(key, g);
      };
      if (marker < 0) {
        add(`CRASH/TIMEOUT: ${stderr.trim().split("\n").slice(-2).join(" | ")}`);
        continue;
      }
      void stdout;
      const r = (await file.json()) as { status: string; message: string | null; tests: { status: string; message: string | null }[] };
      if (r.status !== "OK") add(`HARNESS ${r.status}: ${(r.message ?? "").split("\n")[0]}`);
      await file.delete();
      for (const t of r.tests) if (t.status !== "PASS") add((t.message ?? t.status).split("\n")[0]!);
    }
  }),
);
for (const [message, g] of [...groups].sort((a, b) => b[1].count - a[1].count).slice(0, Number(process.argv[3] ?? 45))) {
  console.log(
    `${String(g.count).padStart(5)}  ${message}\n         ${[...g.files].slice(0, 3).join(", ")}${g.files.size > 3 ? ` (+${g.files.size - 3})` : ""}`,
  );
}
