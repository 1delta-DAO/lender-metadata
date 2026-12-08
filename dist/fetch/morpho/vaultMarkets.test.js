import { describe, expect, it } from "vitest";
import { accrueSupply, mergeRoster } from "./vaultMarkets.js";
const T = (c) => "0x" + c.repeat(40);
describe("vault market supply", () => {
    it("dedupes the roster by vault, first source wins", () => {
        expect(mergeRoster([{ vault: T("A"), underlying: T("1"), version: "v2" }], [
            { vault: T("a"), underlying: T("1"), version: "v1" },
            { vault: T("b"), underlying: T("1") },
        ])).toEqual([
            { vault: T("a"), underlying: T("1"), version: "v2" },
            { vault: T("b"), underlying: T("1") },
        ]);
    });
    it("accrues supply as Blue's _accrueInterest, fee minted as shares", () => {
        // Pinned against margin-fetcher's MathLib (wTaylorCompounded,
        // toSharesDown): 900k borrowed at 10 % APR for a year, 10 % fee.
        const m = {
            assets: 1000000000000n,
            shares: 1000000000000000000n,
            borrow: 900000000000n,
            lastUpdate: 0n,
            fee: 100000000000000000n,
        };
        expect(accrueSupply(m, 3170979198n, 31536000n)).toEqual({
            assets: 1094649999988n,
            shares: 1008722015138513675n,
        });
        // Nothing elapsed, nothing borrowed or no rate: the stored state.
        const stored = { assets: m.assets, shares: m.shares };
        expect(accrueSupply(m, 3170979198n, 0n)).toEqual(stored);
        expect(accrueSupply({ ...m, borrow: 0n }, 3170979198n, 1000n)).toEqual(stored);
        expect(accrueSupply(m, 0n, 1000n)).toEqual(stored);
    });
});
