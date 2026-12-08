// ============================================================================
// What every Morpho vault on a Read API chain supplies to which Blue market,
// read on chain. One walk per chain and process feeds two writers that used
// blue-api GraphQL until it is removed on 2027-01-31:
//
//   - `vaultFunded.ts`: which UNLISTED markets vaults fund (the served set);
//   - `morpho.ts`: which curators supply each market (`morpho-curators.json`,
//     GraphQL's `supplyingVaults.state.curators`).
//
// The roster is the factory scan (`data/morpho-factory-vaults.json`: every
// factory vault anyone but 0x…dEaD holds, listed or not), Morpho's listed
// vaults from the Read API, and any `morpho-type-vaults.json` leftovers. Every
// vault funding an unlisted market on 2026-12-08 was itself unlisted, so the
// Read API's listed lists alone would find none of them.
//
// Mirrors margin-fetcher's `readMorphoVaultMarketSupply`
// (`vaults/morpho/fetchFromChain.ts`): a V1 position is valued at the market's
// share price ACCRUED to now (the IRM's `borrowRateView` over the stored
// struct, compounded as Blue's `_accrueInterest` does), like a V2 adapter's
// `expectedSupplyAssets`. The stored price is a floor and on a dormant market
// the gap is unbounded: one Ethereum market idle since 2025-12-22 read 249 USDC
// stored against 28,483 accrued on 2026-12-08, and margin-fetcher serves the
// accrued figure. A vault held through a V2 adapter is not followed; it counts
// when the roster lists it.
// ============================================================================
import { parseAbi } from "viem";
import { multicallRetryUniversal } from "@1delta/providers";
import { readJsonFile } from "../utils/index.js";
import { fetchReadApiListedVaults } from "./readApi.js";
const POOLS_FILE = "./config/morpho-pools.json";
const REGISTRY_FILE = "./data/morpho-type-vaults.json";
// factoryVaults.ts's FACTORY_VAULTS_FILE, spelled out: importing it would
// close an import cycle through morpho.ts.
const FACTORY_VAULTS_FILE = "./data/morpho-factory-vaults.json";
const VAULT_ABI = parseAbi([
    "function totalAssets() view returns (uint256)",
    "function curator() view returns (address)",
    "function owner() view returns (address)",
    "function withdrawQueueLength() view returns (uint256)",
    "function withdrawQueue(uint256) view returns (bytes32)",
    "function adaptersLength() view returns (uint256)",
    "function adapters(uint256) view returns (address)",
    "function marketIdsLength() view returns (uint256)",
    "function marketIds(uint256) view returns (bytes32)",
    "function expectedSupplyAssets(bytes32) view returns (uint256)",
]);
const MORPHO_ABI = parseAbi([
    "function market(bytes32) view returns (uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)",
    "function position(bytes32, address) view returns (uint256 supplyShares, uint128 borrowShares, uint128 collateral)",
    "function idToMarketParams(bytes32) view returns (address loanToken, address collateralToken, address oracle, address irm, uint256 lltv)",
]);
const IRM_ABI = parseAbi([
    "function borrowRateView((address loanToken, address collateralToken, address oracle, address irm, uint256 lltv) marketParams, (uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee) market) view returns (uint256)",
]);
const WAD = 10n ** 18n;
/**
 * A Blue market's supply totals accrued from `lastUpdate` to `now` at the
 * IRM's average rate `rate` (per second, WAD): `Morpho._accrueInterest`, fee
 * minted as supply shares.
 */
export function accrueSupply(m, rate, now) {
    const elapsed = now - m.lastUpdate;
    if (elapsed <= 0n || rate <= 0n || m.borrow === 0n)
        return { assets: m.assets, shares: m.shares };
    const first = rate * elapsed;
    const second = (first * first) / (2n * WAD);
    const third = (second * first) / (3n * WAD);
    const interest = (m.borrow * (first + second + third)) / WAD;
    const assets = m.assets + interest;
    let shares = m.shares;
    if (m.fee !== 0n) {
        const feeAmount = (interest * m.fee) / WAD;
        // SharesMathLib.toSharesDown: virtual 1e6 shares, 1 asset.
        shares += (feeAmount * (m.shares + 1000000n)) / (assets - feeAmount + 1n);
    }
    return { assets, shares };
}
const unwrap = (r) => r && typeof r === "object" && "result" in r ? r.result : r;
const big = (r) => {
    const v = unwrap(r);
    return typeof v === "bigint" ? v : undefined;
};
const hex = (r, len) => {
    const v = unwrap(r);
    return typeof v === "string" && v.length === 2 + len && /^0x[0-9a-fA-F]+$/.test(v)
        ? v.toLowerCase()
        : undefined;
};
const ZERO = "0x0000000000000000000000000000000000000000";
async function call(chainId, calls) {
    if (calls.length === 0)
        return [];
    return (await multicallRetryUniversal({
        chain: chainId,
        calls,
        abi: [...VAULT_ABI, ...MORPHO_ABI, ...IRM_ABI],
        allowFailure: true,
    }));
}
/** Pure-ish: the roster for a chain from the three sources, deduped by vault. */
export function mergeRoster(...lists) {
    const out = new Map();
    for (const list of lists)
        for (const v of list ?? []) {
            const k = v.vault.toLowerCase();
            if (!out.has(k))
                out.set(k, { ...v, vault: k, underlying: v.underlying.toLowerCase() });
        }
    return [...out.values()];
}
/** Read the roster's supply on chain. */
export async function readVaultMarketSupply(chainId, core, roster) {
    if (roster.length === 0)
        return [];
    const PER = ["totalAssets", "curator", "owner", "withdrawQueueLength", "adaptersLength"];
    const r1 = await call(chainId, roster.flatMap((v) => PER.map((name) => ({ address: v.vault, name, args: [] }))));
    const at = (i, k) => r1[i * PER.length + k];
    const isV2 = roster.map((v, i) => (v.version ? v.version === "v2" : big(at(i, 4)) !== undefined));
    const count = (r) => {
        const n = Number(big(r) ?? 0n);
        return Number.isFinite(n) && n > 0 ? Math.min(n, 256) : 0;
    };
    // V1 withdraw queues and V2 adapter lists.
    const r2Calls = [];
    const r2Owner = [];
    roster.forEach((v, i) => {
        const n = count(at(i, isV2[i] ? 4 : 3));
        for (let q = 0; q < n; q++) {
            r2Calls.push({ address: v.vault, name: isV2[i] ? "adapters" : "withdrawQueue", args: [BigInt(q)] });
            r2Owner.push(i);
        }
    });
    const r2 = await call(chainId, r2Calls);
    const queues = roster.map(() => []);
    const adapters = roster.map(() => []);
    r2.forEach((r, k) => {
        const i = r2Owner[k];
        if (isV2[i]) {
            const a = hex(r, 40);
            if (a && a !== ZERO)
                adapters[i].push(a);
        }
        else {
            const id = hex(r, 64);
            if (id)
                queues[i].push(id);
        }
    });
    // V2: which adapters are market adapters, and their market ids.
    const allAdapters = [...new Set(adapters.flat())];
    const lens = await call(chainId, allAdapters.map((a) => ({ address: a, name: "marketIdsLength", args: [] })));
    const idCalls = [];
    allAdapters.forEach((a, k) => {
        for (let j = 0; j < count(lens[k]); j++)
            idCalls.push({ address: a, name: "marketIds", args: [BigInt(j)] });
    });
    const idRes = await call(chainId, idCalls);
    const adapterMarkets = new Map();
    idRes.forEach((r, k) => {
        const id = hex(r, 64);
        if (!id)
            return;
        const a = idCalls[k].address;
        adapterMarkets.set(a, [...(adapterMarkets.get(a) ?? []), id]);
    });
    // Assets: V2 `expectedSupplyAssets`, V1 shares at the market's share price.
    const assetCalls = [...adapterMarkets].flatMap(([a, ids]) => ids.map((id) => ({ address: a, name: "expectedSupplyAssets", args: [id] })));
    const v1Ids = [...new Set(queues.flat())];
    const posCalls = roster.flatMap((v, i) => queues[i].map((id) => ({ address: core, name: "position", args: [id, v.vault] })));
    const [assetRes, marketRes, posRes] = await Promise.all([
        call(chainId, assetCalls),
        call(chainId, v1Ids.flatMap((id) => [
            { address: core, name: "market", args: [id] },
            { address: core, name: "idToMarketParams", args: [id] },
        ])),
        call(chainId, posCalls),
    ]);
    const adapterAssets = new Map();
    assetRes.forEach((r, k) => {
        const v = big(r);
        if (v !== undefined)
            adapterAssets.set(`${assetCalls[k].address}:${assetCalls[k].args[0]}`, v);
    });
    // V1 share prices, accrued to now. A market whose rate cannot be read
    // (zero IRM, a reverting IRM) keeps its stored price.
    const now = BigInt(Math.floor(Date.now() / 1000));
    const stored = v1Ids.flatMap((id, k) => {
        const m = unwrap(marketRes[2 * k]);
        const params = unwrap(marketRes[2 * k + 1]);
        if (!Array.isArray(m) || !m.slice(0, 6).every((x) => typeof x === "bigint"))
            return [];
        const p = Array.isArray(params) ? params : [];
        return [{ id, m: m, params: p }];
    });
    const accruing = stored.filter(({ m, params }) => typeof params[3] === "string" &&
        params[3].toLowerCase() !== ZERO &&
        m[2] > 0n &&
        m[4] < now);
    const rates = await call(chainId, accruing.map(({ m, params }) => ({
        address: params[3],
        name: "borrowRateView",
        args: [
            {
                loanToken: params[0],
                collateralToken: params[1],
                oracle: params[2],
                irm: params[3],
                lltv: params[4],
            },
            {
                totalSupplyAssets: m[0],
                totalSupplyShares: m[1],
                totalBorrowAssets: m[2],
                totalBorrowShares: m[3],
                lastUpdate: m[4],
                fee: m[5],
            },
        ],
    })));
    const rateOf = new Map(accruing.map(({ id }, k) => [id, big(rates[k])]));
    const price = new Map();
    for (const { id, m } of stored) {
        const rate = rateOf.get(id);
        price.set(id, rate === undefined
            ? { assets: m[0], shares: m[1] }
            : accrueSupply({ assets: m[0], shares: m[1], borrow: m[2], lastUpdate: m[4], fee: m[5] }, rate, now));
    }
    let p = 0;
    return roster.map((v, i) => {
        const markets = new Map();
        const enabled = new Set();
        const add = (id, amt) => {
            enabled.add(id);
            if (amt > 0n)
                markets.set(id, (markets.get(id) ?? 0n) + amt);
        };
        if (isV2[i]) {
            for (const a of adapters[i])
                for (const id of adapterMarkets.get(a) ?? [])
                    add(id, adapterAssets.get(`${a}:${id}`) ?? 0n);
        }
        else {
            for (const id of queues[i]) {
                const pos = unwrap(posRes[p++]);
                const shares = Array.isArray(pos) && typeof pos[0] === "bigint" ? pos[0] : 0n;
                const m = price.get(id);
                if (m && m.shares > 0n)
                    add(id, (shares * m.assets) / m.shares);
            }
        }
        const curator = hex(at(i, 1), 40);
        const owner = hex(at(i, 2), 40);
        return {
            vault: v.vault,
            underlying: v.underlying,
            totalAssets: big(at(i, 0)),
            ...(curator && curator !== ZERO ? { curator } : {}),
            ...(owner && owner !== ZERO ? { owner } : {}),
            markets,
            enabled,
        };
    });
}
const cache = new Map();
/**
 * The chain's vault supply (factory scan + listed + registry), memoised per
 * process. THROWS when the roster or the reads fail; callers treat that as
 * "no additions this run" (every file they write merges additively).
 */
export function fetchVaultMarketSupply(chainId) {
    let p = cache.get(chainId);
    if (!p) {
        p = (async () => {
            const core = (await readJsonFile(POOLS_FILE))?.MORPHO_BLUE?.[chainId];
            if (!core)
                throw new Error(`no Morpho Blue core on chain ${chainId}`);
            let factory = {};
            let registry = {};
            try {
                factory = await readJsonFile(FACTORY_VAULTS_FILE);
            }
            catch { }
            try {
                registry = await readJsonFile(REGISTRY_FILE);
            }
            catch { }
            const listed = await fetchReadApiListedVaults(chainId);
            const roster = mergeRoster(factory?.[chainId] ?? [], listed, registry?.MORPHO_BLUE?.[chainId] ?? []);
            return readVaultMarketSupply(chainId, core.toLowerCase(), roster);
        })();
        p.catch(() => cache.delete(chainId));
        cache.set(chainId, p);
    }
    return p;
}
// ─── USD prices for vault assets ────────────────────────────────────────────
/** DefiLlama's coins-API chain slug for the Read API chains it prices. */
const LLAMA_SLUG = {
    "1": "ethereum",
    "10": "optimism",
    "130": "unichain",
    "137": "polygon",
    "143": "monad",
    "988": "stable",
    "999": "hyperliquid",
    "4217": "tempo",
    "5042": "arc",
    "8453": "base",
    "42161": "arbitrum",
    "747474": "katana",
};
/**
 * USD price AND decimals per token from DefiLlama, 60 tokens a request. Its
 * decimals are the ones its price is per: wUSDL `0x7751e2f4…` answers
 * `decimals()` = 6 for an 18-decimal token, which read a 1-wUSDL allocation as
 * $1.07T. A token DefiLlama does not price is absent (its vaults count as $0,
 * as GraphQL's null `supplyAssetsUsd` did).
 */
export async function quoteTokens(chainId, tokens) {
    const out = new Map();
    const slug = LLAMA_SLUG[chainId];
    for (let i = 0; slug && i < tokens.length; i += 60) {
        const ids = tokens.slice(i, i + 60).map((t) => `${slug}:${t}`);
        try {
            const res = await fetch(`https://coins.llama.fi/prices/current/${ids.join(",")}`, {
                signal: AbortSignal.timeout(15_000),
            });
            if (!res.ok)
                continue;
            const coins = (await res.json())?.coins ?? {};
            for (const [id, c] of Object.entries(coins)) {
                if (!(typeof c?.price === "number" && c.price > 0))
                    continue;
                out.set(id.slice(id.indexOf(":") + 1).toLowerCase(), {
                    price: c.price,
                    decimals: Number.isInteger(c?.decimals) ? c.decimals : undefined,
                });
            }
        }
        catch {
            // Unpriced: those vaults count as $0 this run.
        }
    }
    return out;
}
