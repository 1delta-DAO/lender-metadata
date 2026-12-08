// ============================================================================
// Data Updaters
// ============================================================================
import { DEFAULTS, DEFAULTS_SHORT } from "../defaults.js";
import { mergeData, numberToBps } from "../../utils.js";
import { readJsonFile } from "../utils/index.js";
import { Chain } from "@1delta/chain-registry";
import { getMarketsOnChain } from "./fetchMorphoOnChain.js";
import { hasSubgraph, fetchMarketsFromSubgraph, } from "./fetchMorphoSubgraph.js";
import { hasMysticApi, mysticApiUsable, fetchMarketsFromMysticApi, } from "./fetchMysticApi.js";
import { Lender } from "@1delta/lender-registry";
import { computeMorphoMarketId } from "./morphoMarketId.js";
import { fetchVaultFundedUnlistedMarkets } from "./vaultFunded.js";
const labelsFile = "./data/lender-labels.json";
const oraclesFile = "./data/morpho-type-oracles.json";
const poolsFile = "./config/morpho-pools.json";
const marketsFile = "./config/morpho-type-markets.json";
const curatorsFile = "./data/morpho-curators.json";
// Morpho's API no longer serves `Curator.id` (dropped late 2026), so the id is
// derived from the name. Ids already in the curators file win, so curators
// whose id was never their slugified name (e.g. Waterline = "eco-vaults-shf")
// keep it and consumers see no churn.
function loadCuratorIds() {
    const ids = new Map();
    let existing = {};
    try {
        existing = readJsonFile(curatorsFile);
    }
    catch { }
    for (const byMarket of Object.values(existing ?? {}))
        for (const list of Object.values(byMarket ?? {}))
            for (const c of list ?? [])
                if (typeof c?.id === "string" && typeof c?.name === "string")
                    ids.set(c.name, c.id);
    return ids;
}
function curatorId(name, known) {
    return (known.get(name) ??
        name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""));
}
// Chains the main MorphoBlueUpdater walks. A chain is treated as having Morpho
// API coverage iff it is in this list AND `cannotUseApi` returns false for it.
export const MORPHO_MAIN_CHAIN_IDS = [
    "1",
    "10",
    "14",
    "56",
    "130",
    "137",
    "143",
    "239",
    "480",
    "988",
    "999",
    "1135",
    "1329",
    "1868",
    "4114",
    "4217",
    "4326",
    "4663",
    "5042",
    "8453",
    "42161",
    "42220",
    "43111",
    "80094",
    "747474",
    "98866",
    // Added 2026-10-04: Morpho Blue cores with live 1delta markets that no
    // updater walked, so they had no oracle roster at all (Morph $14M, Pharos
    // $24M, Abstract / XDC / Kaia < $1M). No blue-api, subgraph or Mystic
    // coverage: on-chain only (see cannotUseApi).
    "2818",
    "1672",
    "2741",
    "50",
    "8217",
];
/**
 * Chains where we deliberately serve markets Morpho itself does NOT `list`.
 *
 * This is the metadata-side counterpart of `MORPHO_UNLISTED_CHAINS` in
 * margin-fetcher's `lending/public-data/morpho/unlisted.ts`, and **the two must
 * hold the same chain ids**. Nothing can check that across repos, so state the
 * reason at both ends: the fetcher decides which markets are SERVED and PRICED,
 * this file decides which ones get a NAME and an oracle row. A chain in one set
 * and not the other either serves markets with no label, or publishes a roster
 * for markets nobody fetches.
 *
 * 4663 (Robinhood Chain): 189 of its 194 markets are unlisted, ~$570k, and
 * essentially all of it is Longbow — a curated Morpho Blue deployment whose
 * markets Morpho's own frontend does not carry. See LONGBOW.md in lending-sdks.
 *
 * 480 (World Chain): 0 of its 30 markets are listed — Morpho's frontend does not
 * carry the chain at all — while the book holds ~$59.5M supplied. Enabled
 * 2026-09-16 together with `MORPHO_UNLISTED_CHAINS` in lending-sdks
 * (`margin-fetcher/src/lending/public-data/morpho/unlisted.ts`).
 */
const SERVES_UNLISTED_CHAINS = new Set(["4663", "480"]);
/**
 * Optional run scope: `MORPHO_CHAIN_IDS=1,42161 pnpm update:morpho` (and
 * `update:morpho-oracles`) walks only those chains. Every Morpho file merge is
 * additive per chain, so a scoped run leaves the other chains untouched.
 */
export const morphoChainScope = () => {
    const raw = process.env.MORPHO_CHAIN_IDS?.trim();
    return raw ? new Set(raw.split(",").map((c) => c.trim()).filter(Boolean)) : null;
};
/**
 * Per-chain set of "unlisted but vault-funded" market ids (lower-case), or an
 * empty set where the rule does not apply (chains without blue-api coverage,
 * chains in SERVES_UNLISTED_CHAINS) or discovery failed. A failure only means
 * no ADDITIONS this run: every write gated on it merges additively.
 * See `vaultFunded.ts` — the rule margin-fetcher serves by.
 */
export async function vaultFundedMarketIds(chainId, fork) {
    if (fork !== "MORPHO_BLUE" || cannotUseApi(chainId, fork) || SERVES_UNLISTED_CHAINS.has(chainId))
        return new Set();
    try {
        const markets = await fetchVaultFundedUnlistedMarkets(chainId);
        if (markets.length > 0)
            console.log(`Morpho [${chainId}]: ${markets.length} unlisted vault-funded markets served`);
        return new Set(markets.map((m) => m.marketId.toLowerCase()));
    }
    catch (e) {
        console.warn(`Morpho [${chainId}]: vault-funded discovery failed, listed markets only this run:`, e.message);
        return new Set();
    }
}
/**
 * blue-api removes `Market.oracleAddress` on 2026-10-21 in favour of
 * `oracle { address }`, which is null for idle markets (no oracle) — those map
 * to the zero address so the existing zero-address filters still drop them.
 */
const oracleAddressOf = (el) => el?.oracle?.address ??
    // The on-chain, subgraph and Mystic paths emit a flat `oracleAddress` (they
    // never had the blue-api shape). Reading only `oracle.address` turned every
    // market on those chains into a zero-oracle row, so no triplet / oracle row
    // was added there after 2026-10-03 (found 2026-10-04).
    el?.oracleAddress ??
    "0x0000000000000000000000000000000000000000";
export const cannotUseApi = (chainId, fork) => {
    if (fork === "MORPHO_BLUE") {
        return (chainId === Chain.HEMI_NETWORK ||
            chainId === Chain.BERACHAIN ||
            chainId === Chain.SONEIUM ||
            chainId === Chain.SEI_NETWORK ||
            chainId === Chain.BNB_SMART_CHAIN_MAINNET ||
            chainId === Chain.CELO_MAINNET ||
            chainId === Chain.LISK ||
            chainId === Chain.TAC_MAINNET ||
            chainId === Chain.MEGAETH_MAINNET ||
            chainId === Chain.MORPH ||
            chainId === Chain.PHAROS_MAINNET ||
            chainId === Chain.ABSTRACT ||
            chainId === Chain.XDC_NETWORK ||
            chainId === Chain.KAIA_MAINNET ||
            hasMysticApi(chainId));
    }
    return true; // can't use api for moolah
};
function sortEntriesById(data) {
    // Create a new object to avoid mutating the original
    const sortedData = {};
    for (const chainId in data) {
        const protocols = data[chainId];
        sortedData[chainId] = {};
        for (const protocol in protocols) {
            const entries = protocols[protocol];
            // Sort by the 'id' field alphabetically
            const sortedEntries = [...entries].sort((a, b) => String(a?.id ?? "").localeCompare(String(b?.id ?? "")));
            sortedData[chainId][protocol] = sortedEntries;
        }
    }
    return sortedData;
}
/**
 * Merge old and new oracle-roster maps, keyed by the (oracle, loanAsset,
 * collateralAsset) TRIPLET.
 *
 * The oracle belongs in the key. Morpho lets anyone open a market on any
 * oracle, so one loan/collateral pair routinely has several — and every
 * consumer identifies a row by the triplet, not the pair: margin-fetcher's
 * `generateMarketId(oracle, loanAsset, collateralAsset)` builds the
 * `MORPHO_BLUE_<id>` key from all three, and `collectMarketInputs` dedupes on
 * `marketTripletKey(loan, coll, oracle)`.
 *
 * Keyed on the pair alone (as this did until 2026-09-07) the merge silently
 * kept only the LAST row for each pair, on every run, in both directions —
 * old entries displaced by new ones and vice versa. The damage was invisible
 * because the file always looked self-consistent: afterwards no pair has two
 * oracles, which reads as "there is only one" rather than "the rest were
 * dropped". Measured against `morpho-oracles-data.json` (keyed by market id,
 * so unaffected), Ethereum alone had 34 pairs served by multiple oracles —
 * 37 rows this merge was discarding every time it ran.
 *
 * @param {Object} oldDataMap - The old data map with chainId keys
 * @param {Object} newDataMap - The new data map with chainId keys
 * @returns {Object} Merged data map with new data taking precedence
 */
export function mergeOracleDataMaps(oldDataMap, newDataMap) {
    let merged = {};
    // iterate over chains
    const allChainIds = new Set([
        ...Object.keys(oldDataMap || {}),
        ...Object.keys(newDataMap || {}),
    ]);
    for (const chainId of allChainIds) {
        // Get all unique forks from both maps
        const allForks = new Set([
            ...Object.keys(oldDataMap[chainId] || {}),
            ...Object.keys(newDataMap[chainId] || {}),
        ]);
        for (const fork of allForks) {
            const oldEntries = oldDataMap[chainId]?.[fork] || [];
            const newEntries = newDataMap[chainId]?.[fork] || [];
            // Quick-lookup key: the full triplet, lower-cased so a checksum-cased
            // row from one source never reads as distinct from the same row in
            // another.
            const keyOf = (entry) => [entry.oracle, entry.loanAsset, entry.collateralAsset]
                .map((v) => String(v ?? "").toLowerCase())
                .join("-");
            const entryMap = new Map();
            // Add old entries first
            for (const entry of oldEntries) {
                entryMap.set(keyOf(entry), entry);
            }
            // Add new entries (will overwrite old ones with same key)
            for (const entry of newEntries) {
                entryMap.set(keyOf(entry), entry);
            }
            if (!merged[chainId])
                merged[chainId] = {};
            if (!merged[chainId][fork])
                merged[chainId][fork] = [];
            // Convert back to array and sort for consistency
            merged[chainId][fork] = Array.from(entryMap.values()).sort((a, b) => {
                // Sort by loanAsset, then collateralAsset, then oracle — the oracle
                // tiebreak keeps the file order stable now that a pair can hold more
                // than one row.
                if (a.loanAsset !== b.loanAsset) {
                    return a.loanAsset.localeCompare(b.loanAsset);
                }
                if (a.collateralAsset !== b.collateralAsset) {
                    return a.collateralAsset.localeCompare(b.collateralAsset);
                }
                return String(a.oracle ?? "").localeCompare(String(b.oracle ?? ""));
            });
        }
    }
    return merged;
}
/**
 * Append-only merge for morpho-type-markets.json.
 * Unions market ID arrays per fork/chain — never removes existing IDs.
 */
function mergeMarketsAppendOnly(oldData, newData) {
    const merged = {};
    const allForks = new Set([
        ...Object.keys(oldData || {}),
        ...Object.keys(newData || {}),
    ]);
    for (const fork of allForks) {
        merged[fork] = {};
        const allChains = new Set([
            ...Object.keys(oldData?.[fork] || {}),
            ...Object.keys(newData?.[fork] || {}),
        ]);
        for (const chainId of allChains) {
            const oldIds = oldData?.[fork]?.[chainId] || [];
            const newIds = newData?.[fork]?.[chainId] || [];
            merged[fork][chainId] = Array.from(new Set([...oldIds, ...newIds])).sort();
        }
    }
    return merged;
}
export class MorphoBlueUpdater {
    name = "Morpho Blue Markets";
    // to-do: add this to supplyingVaults.state and check the market.id and calculate correctly
    // allocation {
    //   supplyAssets
    //   supplyAssetsUsd
    //   market {
    //     id
    //   }
    // }
    // NB: order by `UniqueKey`, NOT a numeric metric. The blue-api excludes
    // markets with a null metric from the result set when you order by it, so
    // `orderBy: SupplyAssetsUsd` silently drops every zero-supply (idle)
    // market — ~700 on Base alone — and they never get a label. `UniqueKey` is
    // present on every market, so pagination stays stable and complete.
    query(first, skip, chainId) {
        return `
    query GetMarkets {
      markets(first: ${first}, skip: ${skip}, where:  {
         chainId_in: [${chainId}]
      },
      orderBy: UniqueKey,
      orderDirection: Asc
      ) {
        items {
          marketId
          lltv
          oracle {
            address
          }
          irmAddress
          listed
          loanAsset {
            address
            symbol
            decimals
          }
          collateralAsset {
            address
            symbol
            decimals
          }
          supplyingVaults {
            state {
              curators {
                image,
                verified,
                name
              }
            }
          }
        }
      }
    }
    `;
    }
    async fetchMorphoMarkets(chainId) {
        const BASE_URL = "https://blue-api.morpho.org/graphql";
        const PAGE_SIZE = 500;
        const allItems = [];
        let skip = 0;
        while (true) {
            const response = await fetch(BASE_URL, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ query: this.query(PAGE_SIZE, skip, chainId), variables: {} }),
            });
            if (!response.ok) {
                throw new Error(`Network error: ${response.status} - ${response.statusText}`);
            }
            const data = await response.json();
            const items = data.data?.markets?.items ?? [];
            allItems.push(...items);
            if (items.length < PAGE_SIZE)
                break;
            skip += PAGE_SIZE;
        }
        return { markets: { items: allItems } };
    }
    async fetchData() {
        const scope = morphoChainScope();
        const chainids = scope
            ? MORPHO_MAIN_CHAIN_IDS.filter((c) => scope.has(c))
            : MORPHO_MAIN_CHAIN_IDS;
        const MORPHO_BLUE_POOL_DATA = await readJsonFile(poolsFile);
        const MORPHO_BLUE_MARKETS = await readJsonFile(marketsFile);
        const forks = Object.keys(MORPHO_BLUE_POOL_DATA);
        const names = {};
        const shortNames = {};
        const oracles = {};
        const curators = {};
        const curatorIds = loadCuratorIds();
        for (const fork of forks) {
            const forkConfig = MORPHO_BLUE_POOL_DATA[fork];
            for (const chainId of chainids) {
                if (!forkConfig[chainId])
                    continue;
                let marketData;
                try {
                    if (cannotUseApi(chainId, fork)) {
                        // Mystic Finance hosts a Morpho Blue fork on a few chains and
                        // exposes its own indexer; prefer it over on-chain reads WHEN WE
                        // CAN READ IT. Unkeyed it 401s, so gating on `hasMysticApi` alone
                        // spent a request per chain per run to log a fallback warning.
                        if (fork === "MORPHO_BLUE" && mysticApiUsable(chainId)) {
                            try {
                                marketData = await fetchMarketsFromMysticApi(chainId);
                            }
                            catch (error) {
                                console.warn(`Mystic API fetch failed for chain ${chainId}, falling back to on-chain:`, error);
                                marketData = await getMarketsOnChain(chainId, { [fork]: forkConfig }, MORPHO_BLUE_MARKETS);
                            }
                        }
                        else if (fork === "MORPHO_BLUE" && hasSubgraph(chainId)) {
                            // Use subgraph as primary source when available (returns all markets)
                            try {
                                marketData = await fetchMarketsFromSubgraph(chainId);
                            }
                            catch (error) {
                                console.warn(`Subgraph fetch failed for chain ${chainId}, falling back to on-chain:`, error);
                                marketData = await getMarketsOnChain(chainId, { [fork]: forkConfig }, MORPHO_BLUE_MARKETS);
                            }
                        }
                        else {
                            marketData = await getMarketsOnChain(chainId, { [fork]: forkConfig }, MORPHO_BLUE_MARKETS);
                        }
                    }
                    else {
                        marketData = await this.fetchMorphoMarkets(chainId);
                    }
                }
                catch (error) {
                    console.warn(`Failed to fetch ${fork} markets for chain ${chainId}:`, error);
                    continue;
                }
                const items = marketData.markets?.items || [];
                const vaultFunded = await vaultFundedMarketIds(chainId, fork);
                for (const el of items) {
                    const hash = el.marketId ?? el.uniqueKey;
                    const enumName = `${fork}_${hash.slice(2).toUpperCase()}`;
                    // ONE predicate for every write below.
                    //
                    // It used to be spelled out separately at each of the three call
                    // sites, and the label write simply did not carry it — so the roster
                    // described markets it could not price. Measured 2026-09-08: 7,506
                    // MORPHO_BLUE markets had a label in `lender-labels.json` while only
                    // 1,199 had a row in `morpho-oracles-data.json`, and on Robinhood
                    // Chain all 56 Longbow markets were named with 0 priced. A name is
                    // what makes a market look present; the oracle row is what makes it
                    // usable. They have to be gated together or the gap is invisible.
                    //
                    // NOTE the merge for `lender-labels.json` is additive (`mergeData` ->
                    // `deepMerge`), so this is FORWARD-only: labels already written for
                    // unlisted markets survive until something prunes them deliberately.
                    // That is the safe direction — see the null-clobber and pair-keyed
                    // merge losses this file has already caused.
                    const isListed = (el.listed ?? el.whitelisted) === true;
                    // A market is "served" if Morpho lists it, if we have opted this
                    // chain out of Morpho's curation entirely, or if vaults fund it
                    // (>= MORPHO_VAULT_FUNDED_MIN_USD, see vaultFunded.ts) — the same
                    // three cases margin-fetcher serves and prices.
                    const isServed = isListed ||
                        SERVES_UNLISTED_CHAINS.has(chainId) ||
                        vaultFunded.has(String(hash).toLowerCase());
                    if (!oracles[chainId])
                        oracles[chainId] = {};
                    if (!oracles[chainId][fork])
                        oracles[chainId][fork] = [];
                    const oracle = oracleAddressOf(el);
                    // On-chain rows carry no loan object when the token's metadata could
                    // not be read (not in the token list, decimals() unreadable): skip
                    // it rather than abort the whole update.
                    if (!el.loanAsset?.address)
                        continue;
                    const loanAsset = el.loanAsset.address.toLowerCase();
                    const collateralAsset = el.collateralAsset?.address.toLowerCase();
                    const loanAssetDecimals = el.loanAsset.decimals;
                    const collateralAssetDecimals = el.collateralAsset?.decimals;
                    const isZero = (addr) => !addr || addr === "0x0000000000000000000000000000000000000000";
                    if (isServed && !isZero(collateralAsset) && !isZero(loanAsset) && !isZero(oracle)) {
                        oracles[chainId][fork].push({
                            oracle,
                            loanAsset,
                            collateralAsset,
                            loanAssetDecimals,
                            collateralAssetDecimals,
                        });
                    }
                    const loanSym = el.loanAsset?.symbol;
                    const collSym = el.collateralAsset?.symbol;
                    if (!loanSym || !collSym)
                        continue;
                    // Append well-defined market IDs to config only for chains
                    // that cannot use the Morpho API (on-chain / subgraph chains)
                    if (cannotUseApi(chainId, fork)) {
                        const hasValidAssets = !isZero(collateralAsset) &&
                            !isZero(loanAsset) &&
                            !isZero(oracle) &&
                            loanAssetDecimals != null &&
                            collateralAssetDecimals != null;
                        if (hasValidAssets) {
                            if (!MORPHO_BLUE_MARKETS[fork])
                                MORPHO_BLUE_MARKETS[fork] = {};
                            if (!MORPHO_BLUE_MARKETS[fork][chainId])
                                MORPHO_BLUE_MARKETS[fork][chainId] = [];
                            const existing = MORPHO_BLUE_MARKETS[fork][chainId];
                            if (!existing.includes(hash)) {
                                existing.push(hash);
                            }
                        }
                    }
                    const bps = numberToBps(el.lltv);
                    const protocolPrefix = fork === Lender.LISTA_DAO ? "Lista" : "Morpho";
                    const shortPrefix = fork === Lender.LISTA_DAO ? "LD" : "MB";
                    const longName = `${protocolPrefix} ${collSym}-${loanSym} ${bps}`;
                    const shortName = `${shortPrefix} ${collSym}-${loanSym} ${bps}`;
                    // Same gate as the oracle roster above: do not NAME a market whose
                    // oracle we deliberately skipped. Deliberately placed AFTER the
                    // `MORPHO_BLUE_MARKETS` append, which is market DISCOVERY for the
                    // chains that cannot use the API and must keep running regardless of
                    // curation (`fetchMorphoOnChain` / `fetchMysticApi` hardcode the flag
                    // true for exactly that reason).
                    if (isServed) {
                        names[enumName] = longName;
                        shortNames[enumName] = shortName;
                    }
                    // curators
                    if (isServed && !!el.supplyingVaults && el.supplyingVaults.length > 0) {
                        if (!curators[chainId])
                            curators[chainId] = {};
                        const uniqueCuratorList = Array.from(new Map(el.supplyingVaults
                            .flatMap((vault) => vault?.state?.curators || [])
                            .map((curator) => {
                            const id = curatorId(curator.name, curatorIds);
                            return [id, { id, ...curator }];
                        })).values());
                        curators[chainId][enumName] = uniqueCuratorList;
                    }
                }
            }
        }
        // Sort market IDs per chain for stable output
        for (const fork of Object.keys(MORPHO_BLUE_MARKETS)) {
            for (const chainId of Object.keys(MORPHO_BLUE_MARKETS[fork])) {
                if (Array.isArray(MORPHO_BLUE_MARKETS[fork][chainId])) {
                    MORPHO_BLUE_MARKETS[fork][chainId].sort();
                }
            }
        }
        return {
            [labelsFile]: { names, shortNames },
            [oraclesFile]: oracles,
            [poolsFile]: MORPHO_BLUE_POOL_DATA,
            [marketsFile]: MORPHO_BLUE_MARKETS,
            [curatorsFile]: sortEntriesById(curators),
        };
    }
    mergeData(oldData, data, fileKey) {
        if (fileKey === labelsFile) {
            return mergeData(oldData, data, this.defaults[labelsFile]);
        }
        if (fileKey === oraclesFile) {
            return mergeOracleDataMaps(oldData, data);
        }
        if (fileKey === poolsFile) {
            return mergeData(oldData, data);
        }
        if (fileKey === marketsFile) {
            return mergeMarketsAppendOnly(oldData, data);
        }
        if (fileKey === curatorsFile) {
            return mergeData(oldData, data, this.defaults[curatorsFile]);
        }
        throw new Error("Bad File");
    }
    defaults = {
        [labelsFile]: { names: DEFAULTS, shortNames: DEFAULTS_SHORT },
        [oraclesFile]: {},
        [marketsFile]: {},
        [curatorsFile]: {},
    };
}
function normalizeIrmFromItem(el) {
    // Morpho blue-api exposes the IRM as `irmAddress`; on-chain/subgraph paths use `irm`.
    if (typeof el?.irmAddress === "string" && el.irmAddress.startsWith("0x"))
        return el.irmAddress.toLowerCase();
    if (el?.irm == null)
        return null;
    if (typeof el.irm === "string" && el.irm.startsWith("0x"))
        return el.irm.toLowerCase();
    const a = el.irm?.address;
    if (typeof a === "string" && a.startsWith("0x"))
        return a.toLowerCase();
    return null;
}
/**
 * Fetches all isolated markets for a chain (all forks in morpho-pools) with loan/collateral/oracle/irm/lltv.
 * Used by fetchMorphoOracleData to key oracle metadata by canonical market id.
 */
export async function fetchMorphoMarketRowsForChain(chainId) {
    const MORPHO_BLUE_POOL_DATA = await readJsonFile(poolsFile);
    const MORPHO_BLUE_MARKETS = await readJsonFile(marketsFile);
    const forks = Object.keys(MORPHO_BLUE_POOL_DATA);
    const rows = [];
    for (const fork of forks) {
        const forkConfig = MORPHO_BLUE_POOL_DATA[fork];
        if (!forkConfig[chainId])
            continue;
        let marketData;
        try {
            if (cannotUseApi(chainId, fork)) {
                // Same key gate as the batch path above: unkeyed, this branch can
                // only 401, so the on-chain read is the real source here.
                if (fork === "MORPHO_BLUE" && mysticApiUsable(chainId)) {
                    try {
                        marketData = await fetchMarketsFromMysticApi(chainId);
                    }
                    catch (error) {
                        console.warn(`Mystic API fetch failed for chain ${chainId}, falling back to on-chain:`, error);
                        marketData = await getMarketsOnChain(chainId, { [fork]: forkConfig }, MORPHO_BLUE_MARKETS);
                    }
                }
                else if (fork === "MORPHO_BLUE" && hasSubgraph(chainId)) {
                    try {
                        marketData = await fetchMarketsFromSubgraph(chainId);
                    }
                    catch (error) {
                        console.warn(`Subgraph fetch failed for chain ${chainId}, falling back to on-chain:`, error);
                        marketData = await getMarketsOnChain(chainId, { [fork]: forkConfig }, MORPHO_BLUE_MARKETS);
                    }
                }
                else {
                    marketData = await getMarketsOnChain(chainId, { [fork]: forkConfig }, MORPHO_BLUE_MARKETS);
                }
            }
            else {
                // API-capable chain: try the Morpho blue-api, but fall back to subgraph /
                // on-chain on failure so a schema change (e.g. a 400 from a renamed field)
                // doesn't silently drop the entire chain's markets.
                try {
                    const updater = new MorphoBlueUpdater();
                    marketData = await updater.fetchMorphoMarkets(chainId);
                }
                catch (apiError) {
                    console.warn(`Morpho API fetch failed for chain ${chainId}, falling back to on-chain:`, apiError instanceof Error ? apiError.message : apiError);
                    if (fork === "MORPHO_BLUE" && hasSubgraph(chainId)) {
                        try {
                            marketData = await fetchMarketsFromSubgraph(chainId);
                        }
                        catch {
                            marketData = await getMarketsOnChain(chainId, { [fork]: forkConfig }, MORPHO_BLUE_MARKETS);
                        }
                    }
                    else {
                        marketData = await getMarketsOnChain(chainId, { [fork]: forkConfig }, MORPHO_BLUE_MARKETS);
                    }
                }
            }
        }
        catch (error) {
            console.warn(`fetchMorphoMarketRowsForChain [${chainId}] fork ${fork}:`, error);
            continue;
        }
        const items = marketData.markets?.items || [];
        for (const el of items) {
            const hash = el.marketId ?? el.uniqueKey;
            const oracle = oracleAddressOf(el);
            const loanAsset = el.loanAsset?.address?.toLowerCase();
            const collateralAsset = el.collateralAsset?.address?.toLowerCase();
            const lltvStr = el.lltv != null ? String(el.lltv) : "";
            const irm = normalizeIrmFromItem(el);
            const isZero = (addr) => !addr || addr === "0x0000000000000000000000000000000000000000";
            if (isZero(collateralAsset) || isZero(loanAsset) || isZero(oracle) || !hash)
                continue;
            if (irm && lltvStr) {
                try {
                    const computed = computeMorphoMarketId({
                        loanToken: loanAsset,
                        collateralToken: collateralAsset,
                        oracle: oracle.toLowerCase(),
                        irm,
                        lltv: lltvStr,
                    });
                    if (computed.toLowerCase() !== hash.toLowerCase()) {
                        console.warn(`[morpho] market id mismatch chain=${chainId} fork=${fork}: onchain ${hash} vs computed ${computed}`);
                    }
                }
                catch {
                    /* ignore */
                }
            }
            rows.push({
                fork,
                uniqueKey: hash,
                oracleAddress: oracle.toLowerCase(),
                loanAsset,
                collateralAsset,
                loanAssetDecimals: el.loanAsset?.decimals,
                collateralAssetDecimals: el.collateralAsset?.decimals,
                lltv: lltvStr,
                irm: irm ?? "",
            });
        }
    }
    return rows;
}
