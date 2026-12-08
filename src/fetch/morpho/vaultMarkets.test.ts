import { describe, expect, it } from "vitest";
import { accrueSupply, mergeRoster } from "./vaultMarkets.js";

const T = (c: string) => "0x" + c.repeat(40);

describe("vault market supply", () => {
  it("dedupes the roster by vault, first source wins", () => {
    expect(
      mergeRoster(
        [{ vault: T("A"), underlying: T("1"), version: "v2" }],
        [
          { vault: T("a"), underlying: T("1"), version: "v1" },
          { vault: T("b"), underlying: T("1") },
        ],
      ),
    ).toEqual([
      { vault: T("a"), underlying: T("1"), version: "v2" },
      { vault: T("b"), underlying: T("1") },
    ]);
  });

  it("accrues supply as Blue's _accrueInterest, fee minted as shares", () => {
    // Pinned against margin-fetcher's MathLib (wTaylorCompounded,
    // toSharesDown): 900k borrowed at 10 % APR for a year, 10 % fee.
    const m = {
      assets: 1_000_000_000_000n,
      shares: 1_000_000_000_000_000_000n,
      borrow: 900_000_000_000n,
      lastUpdate: 0n,
      fee: 100_000_000_000_000_000n,
    };
    expect(accrueSupply(m, 3_170_979_198n, 31_536_000n)).toEqual({
      assets: 1_094_649_999_988n,
      shares: 1_008_722_015_138_513_675n,
    });
    // Nothing elapsed, nothing borrowed or no rate: the stored state.
    const stored = { assets: m.assets, shares: m.shares };
    expect(accrueSupply(m, 3_170_979_198n, 0n)).toEqual(stored);
    expect(accrueSupply({ ...m, borrow: 0n }, 3_170_979_198n, 1_000n)).toEqual(
      stored,
    );
    expect(accrueSupply(m, 0n, 1_000n)).toEqual(stored);
  });
});
