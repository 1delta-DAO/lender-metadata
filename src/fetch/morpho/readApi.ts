// ============================================================================
// Morpho's REST Read API (https://api.morpho.org), the replacement for the
// blue-api GraphQL endpoint, which Morpho removes on 2027-01-31. Plan and
// measurements: lending-sdks `docs/lending/MORPHO_READ_API_MIGRATION.md`.
//
// What the Read API does NOT carry, and where it comes from here instead:
//   - market state, USD values, token symbols/decimals: on chain and from the
//     token lists (`marketsFromReadApi.ts`);
//   - a market's `listed` flag: `listed` is a FILTER, so it is a second list;
//   - unlisted vaults: the factory scan (`factoryVaults.ts`), because
//     `/v0/vaults-v1` and `/v0/vaults-v2` list listed vaults only.
//
// THE RATE LIMIT is 5,000 requests an hour per IP, shared with GraphQL and with
// anything else on the same IP; going over blocks the IP (the 429's
// `Retry-After` asks for a week, the block measured on 2026-12-08 lifted the
// same day). So every call here is paced to 2 a second, a run stops after
// RUN_BUDGET requests, and one 403 / 429 stops every further call of the run
// rather than retrying into a longer block. With `MORPHO_API_KEY` set, calls
// go to the keyed host with `x-api-key`.
// ============================================================================

const PUBLIC_URL = "https://api.morpho.org";
const PRIVATE_URL = "https://private.api.morpho.org";

/** 2 requests a second. */
const MIN_INTERVAL_MS = 500;
/** Per process. A full `update:dataset` needs about 80. */
export const RUN_BUDGET = 1_000;
const TIMEOUT_MS = 20_000;

const ID = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const UINT = /^\d+$/;

let queue: Promise<unknown> = Promise.resolve();
let lastAt = 0;
let sent = 0;
let blocked: string | undefined;

type Query = Record<string, string | number | boolean | undefined>;

function url(path: string, query: Query): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined) params.set(k, String(v));
  }
  const base = process.env.MORPHO_API_KEY ? PRIVATE_URL : PUBLIC_URL;
  const qs = params.toString();
  return `${base}${path}${qs ? `?${qs}` : ""}`;
}

async function send(path: string, query: Query): Promise<any> {
  if (blocked) throw new Error(`Morpho Read API: ${blocked}, call skipped`);
  if (sent >= RUN_BUDGET) {
    throw new Error(`Morpho Read API: run budget of ${RUN_BUDGET} spent`);
  }
  const wait = lastAt + MIN_INTERVAL_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastAt = Date.now();
  sent++;
  const headers: Record<string, string> = { accept: "application/json" };
  if (process.env.MORPHO_API_KEY) headers["x-api-key"] = process.env.MORPHO_API_KEY;
  const res = await fetch(url(path, query), {
    headers,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status === 403 || res.status === 429) {
    blocked = `HTTP ${res.status} on ${path} (Retry-After ${res.headers.get("retry-after") ?? "?"})`;
    throw new Error(`Morpho Read API: ${blocked}`);
  }
  if (!res.ok) throw new Error(`Morpho Read API: HTTP ${res.status} on ${path}`);
  return res.json();
}

/** One GET, paced and budgeted with every other call of the process. */
export function readApiGet(path: string, query: Query = {}): Promise<any> {
  const p = queue.then(() => send(path, query));
  queue = p.catch(() => undefined);
  return p;
}

/**
 * Walk a cursor-paginated route to the end. All or nothing: a partial list
 * would read as "these markets / vaults do not exist".
 */
export async function readApiPaginate(
  path: string,
  query: Query,
  maxPages = 20
): Promise<unknown[]> {
  const rows: unknown[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const json = await readApiGet(path, { ...query, cursor });
    if (!Array.isArray(json?.data)) throw new Error(`Morpho Read API: no data array on ${path}`);
    rows.push(...json.data);
    if (!json.cursor) return rows;
    cursor = json.cursor;
  }
  throw new Error(`Morpho Read API: more than ${maxPages} pages on ${path}`);
}

/** Test-only. */
export function __resetReadApiForTests(): void {
  queue = Promise.resolve();
  lastAt = 0;
  sent = 0;
  blocked = undefined;
  marketCache.clear();
  vaultCache.clear();
  curatorCache = undefined;
}

// ─── Markets ────────────────────────────────────────────────────────────────

/** A market's config from `/v0/blue/markets`. Lower-case hex throughout. */
export type ReadApiMarket = {
  marketId: string;
  loanToken: string;
  collateralToken: string;
  oracle: string;
  irm: string;
  /** WAD, decimal string. */
  lltv: string;
};

/** One malformed row fails the list (a silent hole is the worse outcome). */
export function parseReadApiMarkets(rows: unknown[]): ReadApiMarket[] {
  return rows.map((raw: any) => {
    const { market_id, loan_token, collateral_token, oracle_address, irm_address, lltv_wad } =
      raw ?? {};
    if (
      !ID.test(String(market_id)) ||
      !ADDRESS.test(String(loan_token)) ||
      !ADDRESS.test(String(collateral_token)) ||
      !ADDRESS.test(String(oracle_address)) ||
      !ADDRESS.test(String(irm_address)) ||
      !UINT.test(String(lltv_wad))
    ) {
      throw new Error(`Morpho Read API: malformed market row ${JSON.stringify(raw)}`);
    }
    return {
      marketId: market_id.toLowerCase(),
      loanToken: loan_token.toLowerCase(),
      collateralToken: collateral_token.toLowerCase(),
      oracle: oracle_address.toLowerCase(),
      irm: irm_address.toLowerCase(),
      lltv: String(lltv_wad),
    };
  });
}

const marketCache = new Map<string, Promise<ReadApiMarket[]>>();

/**
 * Every market Morpho indexes on the chain (`listed: false`, the default), or
 * its listed markets only. Memoised per process, so the market updater and
 * the oracle classifier share one walk.
 */
export function fetchReadApiMarkets(
  chainId: string,
  { listed = false }: { listed?: boolean } = {}
): Promise<ReadApiMarket[]> {
  const key = `${chainId}:${listed ? "listed" : "all"}`;
  let p = marketCache.get(key);
  if (!p) {
    p = readApiPaginate("/v0/blue/markets", {
      chain_id: chainId,
      listed: listed ? "true" : undefined,
      sort_by: "market_id",
      limit: 1000,
    }).then(parseReadApiMarkets);
    p.catch(() => marketCache.delete(key));
    marketCache.set(key, p);
  }
  return p;
}

// ─── Listed vaults ──────────────────────────────────────────────────────────

export type ReadApiVault = { vault: string; underlying: string; version: "v1" | "v2" };

const vaultCache = new Map<string, Promise<ReadApiVault[]>>();

/** Morpho's LISTED V1 and V2 vaults on the chain. Memoised per process. */
export function fetchReadApiListedVaults(chainId: string): Promise<ReadApiVault[]> {
  let p = vaultCache.get(chainId);
  if (!p) {
    const one = (version: "v1" | "v2") =>
      readApiPaginate(`/v0/vaults-${version}`, { chain_ids: chainId, limit: 1000 }).then((rows) =>
        rows.map((raw: any) => {
          if (!ADDRESS.test(String(raw?.vault_address)) || !ADDRESS.test(String(raw?.asset_address)))
            throw new Error(`Morpho Read API: malformed vault row ${JSON.stringify(raw)}`);
          return {
            vault: raw.vault_address.toLowerCase(),
            underlying: raw.asset_address.toLowerCase(),
            version,
          };
        })
      );
    p = Promise.all([one("v1"), one("v2")]).then(([a, b]) => [...a, ...b]);
    p.catch(() => vaultCache.delete(chainId));
    vaultCache.set(chainId, p);
  }
  return p;
}

// ─── Curators ───────────────────────────────────────────────────────────────

/** The shape `data/morpho-curators.json` stores (GraphQL's `Curator`). */
export type ReadApiCurator = { id: string; image?: string; verified?: boolean; name: string };

export type ReadApiCurators = {
  /** `${chainId}:${lower-case address}` → curator. */
  byChainAddress: Map<string, ReadApiCurator>;
  /**
   * Lower-case address → curator, ANY chain: curators reuse their addresses
   * across chains (Steakhouse's Robinhood curator is registered under chain 1
   * only), so this joins on chains the registry does not list.
   */
  byAddress: Map<string, ReadApiCurator>;
};

/**
 * `/v0/curators`. `curator_id` is the id GraphQL's removed `Curator.id`
 * carried (`eco-vaults-shf` = Waterline), so stored ids do not churn. An
 * address registered to two curators is dropped as ambiguous rather than
 * guessed (B.Protocol and Block Analitica share four).
 */
export function parseReadApiCurators(rows: unknown[]): ReadApiCurators {
  const byChain = new Map<string, ReadApiCurator[]>();
  const anyChain = new Map<string, ReadApiCurator[]>();
  const add = (m: Map<string, ReadApiCurator[]>, key: string, c: ReadApiCurator) => {
    const list = m.get(key) ?? [];
    if (!list.some((x) => x.id === c.id)) list.push(c);
    m.set(key, list);
  };
  for (const raw of rows as any[]) {
    const { curator_id, name, image_url, verified, addresses } = raw ?? {};
    if (typeof curator_id !== "string" || typeof name !== "string" || !Array.isArray(addresses))
      throw new Error(`Morpho Read API: malformed curator row ${JSON.stringify(raw)}`);
    const curator: ReadApiCurator = {
      id: curator_id,
      ...(typeof image_url === "string" && image_url ? { image: image_url } : {}),
      ...(typeof verified === "boolean" ? { verified } : {}),
      name: name.trim(),
    };
    for (const a of addresses) {
      if (typeof a?.chain_id !== "number" || !ADDRESS.test(String(a?.curator_address))) continue;
      const addr = a.curator_address.toLowerCase();
      add(byChain, `${a.chain_id}:${addr}`, curator);
      add(anyChain, addr, curator);
    }
  }
  const unique = (m: Map<string, ReadApiCurator[]>) =>
    new Map([...m].filter(([, l]) => l.length === 1).map(([k, l]) => [k, l[0]]));
  return { byChainAddress: unique(byChain), byAddress: unique(anyChain) };
}

let curatorCache: Promise<ReadApiCurators> | undefined;

/** Morpho's curator registry, every chain. Memoised per process. */
export function fetchReadApiCurators(): Promise<ReadApiCurators> {
  if (!curatorCache) {
    curatorCache = readApiPaginate("/v0/curators", { limit: 1000 }).then(parseReadApiCurators);
    curatorCache.catch(() => (curatorCache = undefined));
  }
  return curatorCache;
}
