// ============================================================================
// Gate for the nightly auto-merge: does a dataset update LOSE data?
//
//   npm run check:dataset -- <base-ref> <head-ref>
//
// `update-dataset.yml` merges its own PR when this exits 0, and consumers read
// main, so this is the only thing between a bad fetch and production. An
// updater that throws is harmless (its files keep their old contents); one that
// half-succeeds is not: it writes a shorter file, and a missing lender looks
// exactly like a lender with no markets.
//
// Exit 1 leaves the PR open for a human. It checks for LOSS only: additions and
// changed values (a new oracle address, say) pass.
//
// Thresholds were set by replaying the 60 nightlies up to 2026-12-29: files
// whose rows do not expire never shrank by more than 2.5%, the expiring ones by
// up to 31% (over several unmerged days), and no lender or chain ever vanished.
// ============================================================================

import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_SHRINK = 0.05;

/** Fixed-maturity books, rebuilt every run: matured rows are meant to go. */
const MAX_SHRINK_BY_FILE: Record<string, number> = {
  "data/midnight-markets.json": 0.4,
  "data/term-finance-markets.json": 0.4,
  // One entry per token of an open repo: about ten in all, so a few maturing
  // together is already a large share.
  "data/term-finance-oracles-classified.json": 0.7,
};

/** Run bookkeeping, not data. */
const IGNORED: Record<string, true> = {
  "data/update-manifest.json": true,
  "data/morpho-factory-vaults-scan.json": true,
};

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Number of values that carry information (null and "" do not). */
function countValues(node: Json | undefined): number {
  if (node === null || node === undefined || node === "") return 0;
  if (typeof node !== "object") return 1;
  let n = 0;
  for (const child of Object.values(node)) n += countValues(child);
  return n;
}

/**
 * Keys in the first two levels (lender / chain, in either order) that held data
 * and no longer do. Caught separately because one small lender disappearing is
 * far below any percentage threshold.
 */
function vanishedKeys(before: Json, after: Json, levels: number, path = ""): string[] {
  if (levels === 0) return [];
  if (typeof before !== "object" || before === null || Array.isArray(before)) return [];
  if (typeof after !== "object" || after === null || Array.isArray(after)) return [];
  return Object.entries(before).flatMap(([key, value]) => {
    if (countValues(value) === 0) return [];
    const here = `${path}/${key}`;
    return countValues(after[key]) === 0
      ? [here]
      : vanishedKeys(value, after[key], levels - 1, here);
  });
}

/** Reasons `after` must not replace `before` unreviewed; empty when it may. */
export function findDataLoss(file: string, before: Json, after: Json): string[] {
  if (IGNORED[file]) return [];
  // In an expiring book only the chain has to stay; what hangs below it matures.
  const levels = file in MAX_SHRINK_BY_FILE ? 1 : 2;
  const problems = vanishedKeys(before, after, levels).map((k) => `${file}: ${k} disappeared`);

  const was = countValues(before);
  const is = countValues(after);
  const limit = MAX_SHRINK_BY_FILE[file] ?? MAX_SHRINK;
  if (was - is > was * limit)
    problems.push(
      `${file}: shrank ${(((was - is) / was) * 100).toFixed(1)}% (${was} -> ${is} values, limit ${limit * 100}%)`
    );
  return problems;
}

const git = (...args: string[]): string =>
  execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });

function main(): void {
  const [base, head] = process.argv.slice(2);
  if (!base || !head) {
    console.error("usage: check-dataset <base-ref> <head-ref>");
    process.exit(2);
  }

  const problems: string[] = [];
  const changed = git("diff", "--name-status", "--no-renames", base, head, "--", "config", "data")
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split("\t") as [string, string]);

  for (const [status, file] of changed) {
    if (!file.endsWith(".json") || status === "A") continue;
    if (status === "D") {
      problems.push(`${file}: deleted`);
      continue;
    }
    problems.push(
      ...findDataLoss(
        file,
        JSON.parse(git("show", `${base}:${file}`)),
        JSON.parse(git("show", `${head}:${file}`))
      )
    );
  }

  if (problems.length > 0) {
    // `::error::` so the reasons show up on the run page, not just in the log.
    for (const p of problems.slice(0, 50)) console.log(`::error::${p}`);
    if (problems.length > 50) console.log(`... and ${problems.length - 50} more`);
    process.exit(1);
  }
  console.log(`[check-dataset] ${changed.length} changed file(s), no data loss.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
