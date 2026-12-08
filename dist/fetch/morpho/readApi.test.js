import { afterEach, describe, expect, it, vi } from "vitest";
import { __resetReadApiForTests, fetchReadApiMarkets, parseReadApiCurators, parseReadApiMarkets, readApiGet, } from "./readApi.js";
import { vaultCurator } from "./marketsFromReadApi.js";
const ID = "0x" + "A".repeat(64);
const T = (c) => "0x" + c.repeat(40);
const row = {
    market_id: ID,
    loan_token: T("1"),
    collateral_token: T("2"),
    oracle_address: T("3"),
    irm_address: T("4"),
    lltv_wad: "860000000000000000",
};
afterEach(() => {
    vi.unstubAllGlobals();
    __resetReadApiForTests();
});
describe("Read API parsers", () => {
    it("lower-cases a market row and fails the list on a bad one", () => {
        expect(parseReadApiMarkets([row])).toEqual([
            {
                marketId: ID.toLowerCase(),
                loanToken: T("1"),
                collateralToken: T("2"),
                oracle: T("3"),
                irm: T("4"),
                lltv: "860000000000000000",
            },
        ]);
        expect(() => parseReadApiMarkets([row, { ...row, lltv_wad: "0.86" }])).toThrow(/malformed/);
    });
    it("keys curators by chain and by address, dropping shared addresses", () => {
        const shared = T("c");
        const { byChainAddress, byAddress } = parseReadApiCurators([
            {
                curator_id: "eco-vaults-shf",
                name: "Waterline",
                image_url: "https://x/w.png",
                verified: true,
                addresses: [
                    { chain_id: 1, curator_address: T("A") },
                    { chain_id: 1, curator_address: shared },
                ],
            },
            {
                curator_id: "block-analitica",
                name: "Block Analitica",
                addresses: [{ chain_id: 8453, curator_address: shared }],
            },
        ]);
        expect(byChainAddress.get(`1:${T("a")}`)).toEqual({
            id: "eco-vaults-shf",
            image: "https://x/w.png",
            verified: true,
            name: "Waterline",
        });
        // One registration per chain: both chain keys are unambiguous ...
        expect(byChainAddress.get(`1:${shared}`)?.id).toBe("eco-vaults-shf");
        expect(byChainAddress.get(`8453:${shared}`)?.id).toBe("block-analitica");
        // ... but across chains the address names two curators.
        expect(byAddress.has(shared)).toBe(false);
        expect(byAddress.get(T("a"))?.name).toBe("Waterline");
    });
    it("joins a vault on curator() first, then owner(), on any chain", () => {
        const reg = parseReadApiCurators([
            {
                curator_id: "a",
                name: "A",
                addresses: [{ chain_id: 1, curator_address: T("a") }],
            },
            {
                curator_id: "b",
                name: "B",
                addresses: [{ chain_id: 1, curator_address: T("b") }],
            },
        ]);
        expect(vaultCurator("1", { curator: T("a"), owner: T("b") }, reg)?.id).toBe("a");
        expect(vaultCurator("1", { curator: T("9"), owner: T("b") }, reg)?.id).toBe("b");
        // Registered under chain 1 only, still joins on chain 4663.
        expect(vaultCurator("4663", { curator: T("a") }, reg)?.id).toBe("a");
        expect(vaultCurator("1", { curator: T("9") }, reg)).toBeUndefined();
    });
});
describe("Read API client", () => {
    it("walks the cursor and asks for every market, then the listed ones", async () => {
        const urls = [];
        vi.stubGlobal("fetch", vi.fn(async (url) => {
            urls.push(url);
            const page = url.includes("cursor=c1")
                ? {
                    data: [{ ...row, market_id: "0x" + "b".repeat(64) }],
                    cursor: null,
                }
                : { data: [row], cursor: url.includes("listed=true") ? null : "c1" };
            return new Response(JSON.stringify(page), { status: 200 });
        }));
        expect((await fetchReadApiMarkets("1")).map((m) => m.marketId)).toEqual([
            ID.toLowerCase(),
            "0x" + "b".repeat(64),
        ]);
        expect(await fetchReadApiMarkets("1", { listed: true })).toHaveLength(1);
        expect(urls[0]).toContain("/v0/blue/markets?chain_id=1&sort_by=market_id&limit=1000");
        expect(urls[1]).toContain("cursor=c1");
        expect(urls[2]).toContain("listed=true");
        // Memoised: no further request.
        await fetchReadApiMarkets("1");
        expect(urls).toHaveLength(3);
    });
    it("stops every further call of the run after a 429", async () => {
        const fetchMock = vi.fn(async () => new Response("{}", {
            status: 429,
            headers: { "retry-after": "604800" },
        }));
        vi.stubGlobal("fetch", fetchMock);
        await expect(readApiGet("/v0/curators")).rejects.toThrow(/HTTP 429/);
        await expect(readApiGet("/v0/curators")).rejects.toThrow(/call skipped/);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });
});
