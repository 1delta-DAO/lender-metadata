import { describe, expect, it } from "vitest";
import { factoriesFor, isActiveVault, mergeChain, seedCursor, } from "./factoryVaults.js";
import { MORPHO_API_CHAIN_IDS } from "./morpho.js";
const v = (vault, name) => ({
    vault,
    underlying: "0xu",
    version: "v2",
    ...(name ? { name } : {}),
});
describe("factory vaults", () => {
    it("covers exactly the Morpho API chains", () => {
        // margin-fetcher's MORPHO_READ_API_BLUE_CHAINS, as of 2026-12-08.
        expect([...MORPHO_API_CHAIN_IDS].sort()).toEqual([
            "1",
            "10",
            "130",
            "137",
            "143",
            "480",
            "988",
            "999",
            "4217",
            "4663",
            "5042",
            "8453",
            "42161",
            "747474",
        ].sort());
    });
    it("scans config factories plus the MetaMorpho v1.0 one", () => {
        const cfg = {
            "1": { metaMorphoFactory: "0xAA", vaultV2Factory: "0xBB" },
            "4217": { vaultV2Factory: "0xCC" },
        };
        expect(factoriesFor("1", cfg)).toEqual([
            { address: "0xaa", kind: "v1" },
            { address: "0xa9c3d3a366466fa809d1ae982fb2c46e5fc41101", kind: "v1" },
            { address: "0xbb", kind: "v2" },
        ]);
        expect(factoriesFor("4217", cfg)).toEqual([
            { address: "0xcc", kind: "v2" },
        ]);
        expect(factoriesFor("999", cfg)).toEqual([]);
    });
    it("a vault is active once anyone but 0x…dEaD holds a share", () => {
        expect(isActiveVault(0n, 0n)).toBe(false);
        expect(isActiveVault(10n, 10n)).toBe(false);
        expect(isActiveVault(11n, 10n)).toBe(true);
        expect(isActiveVault(5n, undefined)).toBe(true);
        // Unreadable: dormant until a run can read it.
        expect(isActiveVault(undefined, 0n)).toBe(false);
    });
    it("publishes active vaults, keeps the rest dormant, never removes", () => {
        const out = mergeChain([v("0x01", "Old")], [v("0x02"), v("0x03")], [v("0x01", "Renamed"), v("0x03", "Three"), v("0x04")], new Set(["0x03"]));
        expect(out.published).toEqual([v("0x01", "Renamed"), v("0x03", "Three")]);
        expect(out.dormant).toEqual([v("0x02"), v("0x04")]);
        // A published vault that later reads empty stays published.
        const again = mergeChain(out.published, out.dormant, [], new Set());
        expect(again.published.map((x) => x.vault)).toEqual(["0x01", "0x03"]);
    });
    it("an empty name never overwrites a known one", () => {
        const out = mergeChain([], [v("0x02", "Named")], [v("0x02")], new Set());
        expect(out.dormant).toEqual([v("0x02", "Named")]);
    });
    it("a seeded cursor starts no later than a day before head", () => {
        // 2 s blocks: a day is 43,200 blocks.
        expect(seedCursor(100, 1_000_000, 2)).toBe(1_000_000 - 43_200);
        // A vault newer than that wins.
        expect(seedCursor(990_000, 1_000_000, 2)).toBe(990_000);
        // Without a head, the newest seeded vault.
        expect(seedCursor(100, undefined, undefined)).toBe(100);
        // Never before block 0.
        expect(seedCursor(0, 1_000, 2)).toBe(0);
    });
});
