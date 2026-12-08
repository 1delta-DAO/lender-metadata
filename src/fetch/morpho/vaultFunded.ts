import { parseAbi } from "viem";
import { multicallRetryUniversal } from "@1delta/providers";
import { fetchReadApiMarkets, type ReadApiMarket } from "./readApi.js";
import {
  fetchVaultMarketSupply,
  quoteTokens,
  type VaultMarketSupply,
} from "./vaultMarkets.js";

/**
 * "Unlisted but vault-funded" Morpho Blue markets — the metadata-side
 * counterpart of margin-fetcher's `lending/public-data/morpho/vaultFunded.ts`.
 *
 * SAME RULE, SAME TWO CONSTANTS, IN BOTH REPOS. margin-fetcher decides which of
 * these markets are SERVED and PRICED; this file decides which get a NAME, a
 * curator list and an oracle row. Nothing can check parity across repos, so the
 * reason is stated at both ends (as for `SERVES_UNLISTED_CHAINS` /
 * `MORPHO_UNLISTED_CHAINS`): a market served without a roster row has no label
 * and no oracle classification; a roster row nobody serves is dead weight.
 *
 * The rule: on a chain that applies Morpho's `listed` curation, an unlisted
 * market is served iff Morpho vaults (MetaMorpho V1 and Vault V2) together
 * supply at least {@link MORPHO_VAULT_FUNDED_MIN_USD} to it. Only vaults
 * holding at least {@link MORPHO_VAULT_FUNDED_MIN_VAULT_USD} in total count.
 * Idle markets (no collateral) never qualify.
 *
 * Source (2026-12-08, blue-api GraphQL is removed 2027-01-31): what each vault
 * supplies is read ON CHAIN over the factory scan plus Morpho's listed vaults
 * (`vaultMarkets.ts`). Every vault that funded an unlisted market on that day
 * was itself unlisted, so the Read API's vault lists alone would find none.
 * Listed / idle comes from the Read API's market lists; the vault asset's USD
 * price and decimals from DefiLlama.
 *
 * Why: listed-only hid real exposure. 2026-10-03: Arbitrum xUSD/USDC
 * (0x9e90…7709) — $141M supplied, 100 % utilised, $7.55M from "Vaultik USDC"
 * and "Not Gauntlet" — and Ethereum deUSD/USDC (0xbd1a…1f) were both unlisted,
 * both funded by vaults, both against a drained collateral, and both invisible.
 * Why not unmute those chains: they carry spam unlisted markets (PAXG/USDC
 * "$12.5B", K/USDC "$12.8B", 26 HERMES/USDC on Base). A vault allocation costs
 * real money; a market listing costs nothing.
 */
export const MORPHO_VAULT_FUNDED_MIN_USD = 10_000;

/** Vaults below this total are not counted (dust / test vaults). */
export const MORPHO_VAULT_FUNDED_MIN_VAULT_USD = 1_000;

const ZERO = "0x0000000000000000000000000000000000000000";
const DECIMALS_ABI = parseAbi(["function decimals() view returns (uint8)"]);

export type VaultFundedMarket = { marketId: string; vaultUsd: number };

/** Unlisted and lendable: Morpho indexes it, does not list it, and it has collateral. */
const fundsUnlistedLendable = (
  id: string,
  m: ReadApiMarket | undefined,
  listed: ReadonlySet<string>
): m is ReadApiMarket => !!m && !listed.has(id) && m.collateralToken !== ZERO;

/**
 * Pure: per-market vault USD for unlisted, non-idle markets, at or above
 * `minUsd`. A vault counts toward a market only if the market lends the
 * vault's asset; an unpriced vault counts nowhere.
 */
export function sumVaultFundedOnChain(
  vaults: Pick<VaultMarketSupply, "underlying" | "totalAssets" | "markets">[],
  markets: ReadonlyMap<string, ReadApiMarket>,
  listed: ReadonlySet<string>,
  prices: ReadonlyMap<string, number>,
  decimals: ReadonlyMap<string, number>,
  minUsd: number = MORPHO_VAULT_FUNDED_MIN_USD,
  minVaultUsd: number = MORPHO_VAULT_FUNDED_MIN_VAULT_USD
): VaultFundedMarket[] {
  const byMarket = new Map<string, number>();
  for (const v of vaults) {
    const price = prices.get(v.underlying);
    const dec = decimals.get(v.underlying);
    if (!(price! > 0) || dec === undefined || v.totalAssets === undefined) continue;
    const usd = (raw: bigint) => (Number(raw) / 10 ** dec) * price!;
    if (usd(v.totalAssets) < minVaultUsd) continue;
    for (const [id, raw] of v.markets) {
      const m = markets.get(id);
      if (raw <= 0n || !fundsUnlistedLendable(id, m, listed)) continue;
      if (m.loanToken !== v.underlying) continue;
      byMarket.set(id, (byMarket.get(id) ?? 0) + usd(raw));
    }
  }
  return [...byMarket]
    .filter(([, usd]) => usd >= minUsd)
    .map(([marketId, vaultUsd]) => ({ marketId, vaultUsd }))
    .sort((a, b) => b.vaultUsd - a.vaultUsd || a.marketId.localeCompare(b.marketId));
}

async function readDecimals(chainId: string, tokens: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (tokens.length === 0) return out;
  const res = (await multicallRetryUniversal({
    chain: chainId,
    calls: tokens.map((address) => ({ address, name: "decimals", args: [] })),
    abi: DECIMALS_ABI,
    allowFailure: true,
  })) as unknown[];
  tokens.forEach((t, i) => {
    const r: any = res[i];
    const v = r && typeof r === "object" && "result" in r ? r.result : r;
    const n = typeof v === "bigint" ? Number(v) : v;
    if (Number.isInteger(n)) out.set(t, n);
  });
  return out;
}

async function discover(chainId: string): Promise<VaultFundedMarket[]> {
  const [vaults, all, listedRows] = await Promise.all([
    fetchVaultMarketSupply(chainId),
    fetchReadApiMarkets(chainId),
    fetchReadApiMarkets(chainId, { listed: true }),
  ]);
  const markets = new Map(all.map((m) => [m.marketId, m]));
  const listed = new Set(listedRows.map((m) => m.marketId));
  // Price only the assets of vaults that fund an unlisted market.
  const tokens = [
    ...new Set(
      vaults
        .filter((v) =>
          [...v.markets].some(
            ([id, raw]) => raw > 0n && fundsUnlistedLendable(id, markets.get(id), listed)
          )
        )
        .map((v) => v.underlying)
    ),
  ];
  if (tokens.length === 0) return [];
  const quotes = await quoteTokens(chainId, tokens);
  const prices = new Map([...quotes].map(([t, q]) => [t, q.price]));
  // DefiLlama's decimals are the ones its price is per; `decimals()` only
  // fills a token it priced without them.
  const decimals = await readDecimals(
    chainId,
    tokens.filter((t) => quotes.has(t) && quotes.get(t)!.decimals === undefined)
  );
  for (const [t, q] of quotes) if (q.decimals !== undefined) decimals.set(t, q.decimals);
  return sumVaultFundedOnChain(vaults, markets, listed, prices, decimals);
}

const cache = new Map<string, Promise<VaultFundedMarket[]>>();

/**
 * Vault-funded unlisted markets of a chain. Memoised per process so
 * `MorphoBlueUpdater` and `fetchMorphoOracleData` see the same set in one run.
 * THROWS on failure — callers decide; both treat it as "no additions", which
 * is safe because every write they make is additive.
 */
export function fetchVaultFundedUnlistedMarkets(chainId: string): Promise<VaultFundedMarket[]> {
  let p = cache.get(chainId);
  if (!p) {
    p = discover(chainId);
    p.catch(() => cache.delete(chainId));
    cache.set(chainId, p);
  }
  return p;
}
