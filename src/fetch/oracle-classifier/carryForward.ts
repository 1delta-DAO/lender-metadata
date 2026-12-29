/**
 * Merge a fresh oracle classification over the committed one without letting a
 * failed READ erase what the file already knows.
 *
 * Every classifier reads through multicalls with `allowFailure`, which report a
 * dead RPC exactly like a revert: `null`. Written wholesale, one throttled chain
 * turned decoded feeds into "UNKNOWN" (2026-12-29: ten ZetaChain rows) while the
 * run exited 0.
 *
 * The distinction that matters is WHAT went missing:
 *   - an identity field (the feed / oracle address, a token symbol) went
 *     known -> null: the read failed, keep the previous entry;
 *   - the address CHANGED: a real reconfiguration, take the fresh entry even
 *     when it is undecoded. The old description belongs to another feed;
 *   - same address, price known -> UNKNOWN: a failed read where the price comes
 *     from a static description (`staticPrice`), but a real signal where it is
 *     derived from a live quote (Silo, Fluid) — there the fresh entry stands.
 */

type Node = Record<string, unknown>;

export type CarryForwardOptions = {
  /** Fields that never legitimately go from a value to null. */
  identity: string[];
  /** The price description is read from the feed itself, not from a live quote. */
  staticPrice?: boolean;
  /** Provider the classifier writes when it could not name the mechanism. */
  fallbackProvider?: string;
  /** The roster only grows, so an entry missing from the run is a read gap. */
  keepMissing?: boolean;
};

const isObject = (v: unknown): v is Node =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isEntry = (v: Node): boolean => "priceDescription" in v;
const isKnown = (v: unknown): boolean =>
  v !== null && v !== undefined && v !== "" && v !== "UNKNOWN";

export function carryForward(
  prev: unknown,
  next: unknown,
  options: CarryForwardOptions
): Node {
  let kept = 0;

  const mergeEntry = (was: Node, is: Node): Node => {
    const changed = options.identity.some(
      (f) => isKnown(was[f]) && isKnown(is[f]) && was[f] !== is[f]
    );
    if (changed) return is;
    const unread =
      options.identity.some((f) => isKnown(was[f]) && !isKnown(is[f])) ||
      (options.staticPrice === true &&
        isKnown(was.priceDescription) &&
        !isKnown(is.priceDescription));
    if (unread) {
      kept++;
      return was;
    }
    if (
      options.fallbackProvider &&
      is.provider === options.fallbackProvider &&
      isKnown(was.provider) &&
      was.provider !== is.provider
    ) {
      kept++;
      return { ...is, provider: was.provider };
    }
    return is;
  };

  const merge = (was: Node, is: Node): Node => {
    if (isEntry(is)) return isEntry(was) ? mergeEntry(was, is) : is;

    const out: Node = {};
    for (const [key, value] of Object.entries(is)) {
      const before = was[key];
      out[key] = isObject(before) && isObject(value) ? merge(before, value) : value;
    }
    // A populated block that came back empty is a chain that could not be read.
    const unread = Object.keys(is).length === 0;
    for (const [key, value] of Object.entries(was)) {
      if (key in is || !isObject(value)) continue;
      if (isEntry(value) && !unread && !options.keepMissing) continue; // delisted
      out[key] = value;
      kept++;
    }
    return out;
  };

  const merged = merge(isObject(prev) ? prev : {}, isObject(next) ? next : {});
  if (kept > 0)
    console.warn(`  kept ${kept} previous entries/blocks this run could not read`);
  return merged;
}

/**
 * Run `classify` for each chain; one that throws (dead RPC, multicall budget) is
 * skipped instead of discarding every other chain's work. `carryForward` then
 * keeps its previous block.
 */
export async function forEachChain<T>(
  label: string,
  chains: Iterable<[string, T]>,
  classify: (chainId: string, value: T) => Promise<void>
): Promise<void> {
  for (const [chainId, value] of chains) {
    try {
      await classify(chainId, value);
    } catch (e) {
      // `::warning::` surfaces it on the GitHub Actions run page.
      console.warn(
        `::warning::${label} [${chainId}] failed, previous block kept: ${e instanceof Error ? e.message : e}`
      );
    }
  }
}
