import { describe, it, expect } from "vitest";
import {
  MORPHO_VAULT_FUNDED_MIN_USD,
  MORPHO_VAULT_FUNDED_MIN_VAULT_USD,
  sumVaultFundedOnChain,
} from "./vaultFunded.js";
import type { ReadApiMarket } from "./readApi.js";

// Same rule and constants as margin-fetcher's `morpho/vaultFunded.ts` — keep
// these assertions identical to its test so a drift on either side fails.
const A = "0x" + "a".repeat(64);
const B = "0x" + "b".repeat(64);
const C = "0x" + "c".repeat(64);
const COLL = "0x" + "d".repeat(40);
const USDC = "0x" + "1".repeat(40);
const WETH = "0x" + "2".repeat(40);
const ZERO = "0x" + "0".repeat(40);

const usdc = (n: number) => BigInt(Math.round(n * 1e6));
const vault = (total: number, markets: Array<[string, number]>, underlying = USDC) => ({
  underlying,
  totalAssets: usdc(total),
  markets: new Map(markets.map(([id, n]) => [id, usdc(n)])),
});
const market = (loanToken: string, collateralToken: string) =>
  ({ loanToken, collateralToken }) as ReadApiMarket;
const markets = new Map([
  [A, market(USDC, COLL)],
  [B, market(USDC, COLL)],
  // Idle: nothing to lend against.
  [C, market(USDC, ZERO)],
]);
const prices = new Map([[USDC, 1]]);
const decimals = new Map([[USDC, 6]]);
const none = new Set<string>();

describe("vault-funded unlisted Morpho markets", () => {
  it("uses $10k summed across vaults and a $1k per-vault floor", () => {
    expect(MORPHO_VAULT_FUNDED_MIN_USD).toBe(10_000);
    expect(MORPHO_VAULT_FUNDED_MIN_VAULT_USD).toBe(1_000);
  });

  it("sums vaults per unlisted market, at $10k", () => {
    const out = sumVaultFundedOnChain(
      [
        vault(6_000, [[A, 6_000]]),
        vault(9_000, [
          [A, 4_000],
          [B, 9_000],
        ]),
      ],
      markets,
      none,
      prices,
      decimals
    );
    expect(out).toEqual([{ marketId: A, vaultUsd: 10_000 }]);
  });

  it("skips listed and idle markets, dust vaults and unknown prices", () => {
    const big = vault(50_000, [
      [A, 20_000],
      [B, 20_000],
      [C, 10_000],
    ]);
    expect(sumVaultFundedOnChain([big], markets, new Set([A]), prices, decimals)).toEqual([
      { marketId: B, vaultUsd: 20_000 },
    ]);
    // A vault under $1k counts for nothing, however it is spread.
    const dust = Array.from({ length: 20 }, () => vault(900, [[A, 900]]));
    expect(sumVaultFundedOnChain(dust, markets, none, prices, decimals)).toEqual([]);
    // Unpriced asset: not funded.
    expect(sumVaultFundedOnChain([big], markets, none, new Map(), decimals)).toEqual([]);
  });

  it("ignores an allocation to a market of another loan token", () => {
    const odd = vault(50_000, [[A, 50_000]], WETH);
    expect(
      sumVaultFundedOnChain([odd], markets, none, new Map([[WETH, 1]]), new Map([[WETH, 6]]))
    ).toEqual([]);
  });

  it("ignores a market Morpho does not index", () => {
    const v = vault(50_000, [["0x" + "e".repeat(64), 50_000]]);
    expect(sumVaultFundedOnChain([v], markets, none, prices, decimals)).toEqual([]);
  });
});
