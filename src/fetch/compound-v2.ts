import { DataUpdater } from "../types.js";
import { mergeData } from "../utils.js";
import {
  fetchCompoundV2TypeTokenData,
  type CompoundV2ForkArray,
} from "./compound-v2/fetchEverything.js";

const pools = "./config/compound-v2-pools.json";
const tokens = "./data/compound-v2-c-tokens.json";
const tokenArray = "./data/compound-v2-tokens.json";
const reservesPath = "./data/compound-v2-reserves.json";
const oraclesPath = "./data/compound-v2-oracles.json";


/**
 * Keep a known `mintPaused` / `borrowPaused: true` when this run could not
 * resolve that flag.
 *
 * The token arrays are replaced wholesale, and an unresolved flag is omitted
 * (see ./compound-v2/pause.ts), so one failed RPC read would otherwise drop
 * "paused" from a market that still is. Only `true` is kept: repeating an old
 * `false` would claim "open" without having read it.
 */
export function keepKnownPauses(
  oldData: CompoundV2ForkArray,
  newData: CompoundV2ForkArray
): CompoundV2ForkArray {
  const out: CompoundV2ForkArray = {};
  for (const [fork, chains] of Object.entries(newData)) {
    out[fork] = {};
    for (const [chain, tokens] of Object.entries(chains)) {
      const known = new Map(
        (oldData[fork]?.[chain] ?? []).map((t) => [t.cToken, t])
      );
      out[fork][chain] = tokens.map((t) => {
        const old = known.get(t.cToken);
        const mintPaused = t.mintPaused ?? (old?.mintPaused || undefined);
        const borrowPaused = t.borrowPaused ?? (old?.borrowPaused || undefined);
        return {
          ...t,
          ...(mintPaused !== undefined ? { mintPaused } : {}),
          ...(borrowPaused !== undefined ? { borrowPaused } : {}),
        };
      });
    }
  }
  return out;
}

export class CompoundV2Updater implements DataUpdater {
  name = "Compound V2";

  async fetchData(): Promise<Partial<any>> {
    const { cTokens, cTokenArray, reserves, COMPOUND_V2_COMPTROLLERS, oracles } =
      await fetchCompoundV2TypeTokenData();
    // Placeholder for another data source
    // This could fetch from another API, parse files, etc.
    return {
      [tokenArray]: cTokenArray,
      [tokens]: cTokens,
      [reservesPath]: reserves,
      [oraclesPath]: oracles,
      [pools]: COMPOUND_V2_COMPTROLLERS,
    };
  }

  mergeData(oldData: any, data: any, fileKey: string): Partial<any> {
    return mergeData(
      oldData,
      fileKey === tokenArray ? keepKnownPauses(oldData, data) : data
    );
  }

  defaults = {};
}
