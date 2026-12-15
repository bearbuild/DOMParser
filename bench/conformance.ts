// Runs the W3C XML Conformance Test Suite through this package and through @xmldom/xmldom,
// with the same cases and the same pass criteria (see test/conformance/xmlconf.ts).
//
//   bun bench/conformance.ts

import { DOMParser as XmldomParser } from "@xmldom/xmldom";
import { type Parse, loadCases, runCase } from "../test/conformance/xmlconf.ts";

const parsers: Record<string, Parse | undefined> = {
  "@bearbuild/domparser": undefined,
  // xmldom reports most well-formedness errors to a callback and carries on. Counting any
  // reported error as a rejection is the reading most favourable to it.
  "@xmldom/xmldom": (source) => {
    let failure: string | null = null;
    const doc = new XmldomParser({
      onError: (level, message) => {
        if (level !== "warning") failure ??= message;
      },
    }).parseFromString(source, "application/xml");
    if (failure !== null) throw new Error(failure);
    return doc as never;
  },
};

const cases = (await loadCases()).filter((c) => c.type !== "error");
for (const [name, parse] of Object.entries(parsers)) {
  const counts: Record<string, [pass: number, total: number]> = {};
  const samples: string[] = [];
  for (const c of cases) {
    const outcome = await runCase(c, parse);
    const n = (counts[c.type] ??= [0, 0]);
    n[1]++;
    if (outcome.ok) n[0]++;
    else if (samples.length < 6) samples.push(`  ${c.id}: ${outcome.detail.split("\n")[0]}`);
  }
  const total = Object.values(counts).reduce((sum, [p]) => sum + p, 0);
  console.log(`${name}: ${total} of ${cases.length}`);
  for (const [type, [p, t]] of Object.entries(counts)) console.log(`  ${type.padEnd(8)} ${p} / ${t}`);
  if (process.argv.includes("-v")) console.log(samples.join("\n"));
}
