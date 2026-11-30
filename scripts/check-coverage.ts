import { readFileSync } from "fs";
import { resolve } from "path";

type Metric = "lines" | "branches" | "functions" | "statements";

interface Counter {
  total: number;
  covered: number;
}

type FileSummary = Record<Metric, Counter>;

const SUMMARY = resolve(__dirname, "../coverage/coverage-summary.json");
const SCOPE = "contracts/v2/";
const THRESHOLDS: Partial<Record<Metric, number>> = { lines: 95, branches: 85, functions: 95 };

function pct(c: Counter): number {
  return c.total === 0 ? 100 : (c.covered / c.total) * 100;
}

function main(): number {
  const summary = JSON.parse(readFileSync(SUMMARY, "utf8")) as Record<string, FileSummary>;
  const root = resolve(__dirname, "..") + "/";
  const files = Object.entries(summary)
    .map(([file, s]): [string, FileSummary] => [file.startsWith(root) ? file.slice(root.length) : file, s])
    .filter(([file]) => file.startsWith(SCOPE));
  if (files.length === 0) {
    console.error(`no files under ${SCOPE} in ${SUMMARY}`);
    return 1;
  }

  const metrics: Metric[] = ["lines", "branches", "functions", "statements"];
  const totals = Object.fromEntries(metrics.map((m) => [m, { total: 0, covered: 0 }])) as FileSummary;
  for (const [file, s] of files) {
    for (const m of metrics) {
      totals[m].total += s[m].total;
      totals[m].covered += s[m].covered;
    }
    console.log(`${file.padEnd(52)} ${metrics.map((m) => pct(s[m]).toFixed(2).padStart(7)).join(" ")}`);
  }

  let failed = false;
  console.log(`\n${SCOPE}** (${files.length} files)`);
  for (const m of metrics) {
    const value = pct(totals[m]);
    const min = THRESHOLDS[m];
    const ok = min === undefined || value >= min;
    if (!ok) failed = true;
    const gate = min === undefined ? "" : ` (min ${min}) ${ok ? "ok" : "FAIL"}`;
    console.log(`  ${m.padEnd(10)} ${value.toFixed(2)}% ${totals[m].covered}/${totals[m].total}${gate}`);
  }
  return failed ? 1 : 0;
}

process.exitCode = main();
