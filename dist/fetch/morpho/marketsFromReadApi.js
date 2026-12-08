// ============================================================================
// Morpho Blue markets of a Read API chain in the shape blue-api GraphQL's
// `markets` query returned, so `MorphoBlueUpdater` and the oracle classifier
// keep their per-item logic while GraphQL goes away (2027-01-31).
//
//   - config (ids, tokens, oracle, IRM, LLTV): `/v0/blue/markets`, every
//     market Morpho indexes on the chain;
//   - `listed`: a second walk with `listed=true` (it is a filter, not a field);
//   - token symbols / decimals: `symbol()` / `decimals()` on chain, which is
//     what Morpho's indexer reported, then the 1delta token list;
//   - `supplyingVaults.state.curators`: the vaults that have each market
//     enabled (`vaultMarkets.ts`, read on chain: V1 withdraw queue, V2 adapter
//     market ids) joined on `curator()` / `owner()` to Morpho's curator
//     registry (`/v0/curators`). GraphQL listed V1 vaults only; V2 and
//     unlisted vaults are counted here too (checked 2026-12-08 on chain 1).
//
// Token metadata and curators are resolved for SERVED markets only (listed
// plus the ids the caller names): Base indexes ~4,300 markets and all but a
// few hundred are dust or tests nothing labels.
// ============================================================================
import { fetchReadApiCurators, fetchReadApiMarkets } from "./readApi.js";
import { fetchVaultMarketSupply } from "./vaultMarkets.js";
import { getDeltaTokenList, readErc20Meta } from "./fetchMorphoOnChain.js";
const ZERO = "0x0000000000000000000000000000000000000000";
const metaCache = new Map();
async function tokenMeta(chainId, tokens) {
    const want = [...new Set(tokens)].filter((t) => t !== ZERO);
    const missing = want.filter((t) => !metaCache.has(`${chainId}:${t}`));
    if (missing.length > 0) {
        const chain = await readErc20Meta(chainId, missing);
        const rest = missing.filter((t) => !chain.has(t) || chain.get(t).symbol === "unknown");
        const list = rest.length > 0 ? ((await getDeltaTokenList(chainId).catch(() => undefined)) ?? {}) : {};
        for (const t of missing) {
            const c = chain.get(t);
            const l = list[t];
            const symbol = c && c.symbol !== "unknown" ? c.symbol : typeof l?.symbol === "string" ? l.symbol : c?.symbol;
            const decimals = c?.decimals ?? (Number.isInteger(l?.decimals) ? l.decimals : undefined);
            if (symbol && decimals !== undefined)
                metaCache.set(`${chainId}:${t}`, { address: t, symbol, decimals });
        }
    }
    const out = new Map();
    for (const t of want) {
        const m = metaCache.get(`${chainId}:${t}`);
        if (m)
            out.set(t, m);
    }
    return out;
}
/** The curator of a vault per the registry: `curator()` first, then `owner()`. */
export function vaultCurator(chainId, v, registry) {
    for (const a of [v.curator, v.owner]) {
        if (!a)
            continue;
        const c = registry.byChainAddress.get(`${chainId}:${a}`) ?? registry.byAddress.get(a);
        if (c)
            return c;
    }
    return undefined;
}
/**
 * `{ markets: { items } }` in blue-api's shape. THROWS when a Read API list
 * fails; a curator failure only leaves `supplyingVaults` empty.
 */
export async function fetchMarketsFromReadApi(chainId, { served } = {}) {
    const [all, listedRows] = await Promise.all([
        fetchReadApiMarkets(chainId),
        fetchReadApiMarkets(chainId, { listed: true }),
    ]);
    const listed = new Set(listedRows.map((m) => m.marketId));
    const describe = (id) => served !== undefined && (served === "all" || listed.has(id) || served.has(id));
    const described = all.filter((m) => describe(m.marketId));
    const meta = described.length
        ? await tokenMeta(chainId, described.flatMap((m) => [m.loanToken, m.collateralToken]))
        : new Map();
    const curatorsByMarket = new Map();
    if (described.length) {
        try {
            const [supply, registry] = await Promise.all([
                fetchVaultMarketSupply(chainId),
                fetchReadApiCurators(),
            ]);
            for (const v of supply) {
                const c = vaultCurator(chainId, v, registry);
                if (!c)
                    continue;
                for (const id of v.enabled) {
                    const list = curatorsByMarket.get(id) ?? [];
                    if (!list.some((x) => x.id === c.id))
                        list.push(c);
                    curatorsByMarket.set(id, list);
                }
            }
        }
        catch (e) {
            console.warn(`Morpho [${chainId}]: curator join failed, none written this run:`, e.message);
        }
    }
    // A described market whose token metadata could not be read carries no
    // token object, so no label or oracle row is written for it (the on-chain
    // path's rule); an undescribed one carries the address alone.
    const token = (address, described) => address === ZERO ? null : !described ? { address } : meta.get(address);
    const items = all.map((m) => ({
        marketId: m.marketId,
        lltv: m.lltv,
        oracle: m.oracle === ZERO ? null : { address: m.oracle },
        irmAddress: m.irm,
        listed: listed.has(m.marketId),
        loanAsset: token(m.loanToken, describe(m.marketId)),
        collateralAsset: token(m.collateralToken, describe(m.marketId)),
        supplyingVaults: (curatorsByMarket.get(m.marketId) ?? []).map((c) => ({
            state: { curators: [c] },
        })),
    }));
    return { markets: { items } };
}
