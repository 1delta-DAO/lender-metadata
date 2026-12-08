// ============================================================================
// data/morpho-factory-vaults.json: every Morpho vault (MetaMorpho V1 and Vault
// V2) a Morpho factory created on the chains whose vaults used to come from
// Morpho's GraphQL API, which is removed 2027-01-31.
//
// Morpho's Read API lists LISTED vaults only. The unlisted ones GraphQL served
// ($2.8B of unlisted V1 TVL on Ethereum, most of it held by listed V2 vaults)
// have no other source, so they are found here, on chain, from the factories'
// create events. margin-fetcher reads this roster through data-sdk's
// `morphoFactoryVaults()`, unions it with the Read API's listed vaults and
// drops anything under its value floor before reading state.
//
// It is a SEPARATE file from data/morpho-type-vaults.json on purpose: a
// margin-fetcher released before this file existed routes every chain with a
// `morpho-type-vaults.json` entry to its unfloored on-chain path, so writing
// Ethereum or Base there would serve ~4,000 dust vaults to every consumer
// that had not upgraded yet.
//
// How a chain is covered:
//
//   - The FIRST run per chain seeds from GraphQL (while it answers) and sets
//     each factory's cursor to the newest block GraphQL is known to cover. A
//     full-history log scan is unusable on most of these chains: no public
//     Base RPC served one, and on a pruned node (Arbitrum, Unichain) the scan
//     "succeeds" over an empty range and returns 0 vaults.
//   - Every later run scans each factory from its cursor to head: days of
//     blocks, which every RPC serves.
//   - `--full` (the CLI) adds a full-history scan, for chains whose nodes
//     allow one. GraphQL omits some vaults: 250 of Ethereum's 826 Vault V2s,
//     one of them ByzPrime USD with $6.19M (2026-12-08).
//   - A chain with no cursor and no GraphQL (after 2027-01-31) falls back to a
//     full scan.
//
// DORMANT vaults (no shares, or every share at 0x…dEaD) are kept in the scan
// state and re-checked every run instead of being published: on Base they
// were 2,601 of 3,327 vaults and held $1.5k between them, most of them a $1
// dead deposit and nothing else. A vault enters the published file the first
// time someone else holds a share, and is never removed.
// ============================================================================

import { parseAbi } from "viem";
import {
  getEvmClientUniversal,
  multicallRetryUniversal,
} from "@1delta/providers";
import { readJsonFile } from "../utils/index.js";
import {
  fetchMorphoVaultsByEvents,
  fetchMorphoVaultV2ByEvents,
} from "./fetchMorphoVaultsByEvents.js";
import { MORPHO_API_CHAIN_IDS } from "./morpho.js";
import { dropStubUnderlyings } from "./stubUnderlying.js";
import type { MorphoTypeVault } from "./vaultTypes.js";

export const FACTORY_VAULTS_FILE = "./data/morpho-factory-vaults.json";
export const FACTORY_SCAN_STATE_FILE = "./data/morpho-factory-vaults-scan.json";
const ADDRESSES_FILE = "./config/morpho-addresses.json";

const DEAD = "0x000000000000000000000000000000000000dEaD";

/**
 * MetaMorpho v1.0 factories, which `config/morpho-addresses.json` does not
 * carry (it has the v1.1 factory). Same address on both chains; 88 of
 * Ethereum's 472 V1 vaults came from it.
 */
const LEGACY_METAMORPHO_FACTORIES: Record<string, string[]> = {
  "1": ["0xA9c3D3a366466Fa809d1Ae982Fb2c46E5fC41101"],
  "8453": ["0xA9c3D3a366466Fa809d1Ae982Fb2c46E5fC41101"],
};

/** Each incremental scan starts this many blocks before its cursor (reorgs). */
const REORG_MARGIN_BLOCKS = 1_000n;
/**
 * A seeded cursor never starts later than this before head: GraphQL's index
 * may trail the chain, and a vault created inside that lag is in neither the
 * seed nor a scan that starts after it.
 */
const SEED_LOOKBACK_SECONDS = 24 * 3600;

export type FactoryVaultsFile = Record<string, MorphoTypeVault[]>;

export interface FactoryScanState {
  /** chainId → lowercased factory → last block scanned. */
  scannedTo: Record<string, Record<string, number>>;
  /** chainId → vaults found but not published: no holder but 0x…dEaD. */
  dormant: Record<string, MorphoTypeVault[]>;
}

export interface Factory {
  address: string;
  kind: "v1" | "v2";
}

/** Every factory to scan per chain: config's two, plus the v1.0 ones. */
export function factoriesFor(
  chainId: string,
  addresses: Record<string, any>,
): Factory[] {
  const cfg = addresses[chainId] ?? {};
  const out: Factory[] = [];
  if (cfg.metaMorphoFactory)
    out.push({ address: cfg.metaMorphoFactory.toLowerCase(), kind: "v1" });
  for (const f of LEGACY_METAMORPHO_FACTORIES[chainId] ?? [])
    out.push({ address: f.toLowerCase(), kind: "v1" });
  if (cfg.vaultV2Factory)
    out.push({ address: cfg.vaultV2Factory.toLowerCase(), kind: "v2" });
  return out;
}

/**
 * A vault is ACTIVE once anyone but 0x…dEaD holds a share. Unreadable reads
 * count as dormant, so a flaky RPC delays a vault by a run, never drops it.
 */
export function isActiveVault(
  totalSupply: bigint | undefined,
  deadBalance: bigint | undefined,
): boolean {
  if (totalSupply === undefined || totalSupply === 0n) return false;
  return totalSupply > (deadBalance ?? 0n);
}

/**
 * Fold one chain's run into the published list and the dormant list.
 * Published is append-only (a known vault only gets a name it lacked or a
 * changed one); dormant is everything seen and not yet active.
 */
export function mergeChain(
  published: MorphoTypeVault[],
  dormant: MorphoTypeVault[],
  candidates: MorphoTypeVault[],
  active: Set<string>,
): { published: MorphoTypeVault[]; dormant: MorphoTypeVault[] } {
  const pub = new Map(published.map((v) => [v.vault.toLowerCase(), { ...v }]));
  const sleeping = new Map<string, MorphoTypeVault>();
  for (const v of [...dormant, ...candidates]) {
    const key = v.vault.toLowerCase();
    const known = pub.get(key);
    if (known) {
      if (v.name && known.name !== v.name) known.name = v.name;
      continue;
    }
    const prev = sleeping.get(key);
    sleeping.set(key, { ...prev, ...v, name: v.name || prev?.name });
  }
  for (const [key, v] of sleeping) {
    if (!active.has(key)) continue;
    pub.set(key, v);
    sleeping.delete(key);
  }
  const byAddress = (a: MorphoTypeVault, b: MorphoTypeVault) =>
    a.vault.localeCompare(b.vault);
  const clean = (v: MorphoTypeVault): MorphoTypeVault => {
    const { name, ...rest } = v;
    return name ? { ...rest, name } : rest;
  };
  return {
    published: [...pub.values()].map(clean).sort(byAddress),
    dormant: [...sleeping.values()].map(clean).sort(byAddress),
  };
}

/** The block a seeded cursor starts from (see {@link SEED_LOOKBACK_SECONDS}). */
export function seedCursor(
  newestSeeded: number,
  head: number | undefined,
  blockSeconds: number | undefined,
): number {
  if (head === undefined || !blockSeconds || !(blockSeconds > 0))
    return newestSeeded;
  const lookback = Math.ceil(SEED_LOOKBACK_SECONDS / blockSeconds);
  return Math.max(0, Math.min(Math.max(newestSeeded, head - lookback), head));
}

// ─── GraphQL seed (until 2027-01-31) ─────────────────────────────────────────

interface Seed {
  vaults: MorphoTypeVault[];
  /** Highest creation block per version: each factory kind resumes there. */
  newest: Record<"v1" | "v2", number>;
}

const GRAPHQL = "https://blue-api.morpho.org/graphql";

/** Every vault GraphQL knows on `chains`, or undefined when it cannot say. */
async function fetchGraphqlSeed(
  chains: string[],
): Promise<Map<string, Seed> | undefined> {
  if (chains.length === 0) return new Map();
  const out = new Map<string, Seed>();
  const ids = chains.map(Number).join(", ");
  const queries = {
    v1: (skip: number) =>
      `{ vaults(first: 1000, skip: ${skip}, where: { chainId_in: [${ids}] }) { pageInfo { countTotal } items { address name creationBlockNumber chain { id } asset { address } } } }`,
    v2: (skip: number) =>
      `{ vaultV2s(first: 1000, skip: ${skip}, where: { chainId_in: [${ids}] }) { pageInfo { countTotal } items { address name creationBlockNumber chain { id } asset { address } } } }`,
  };
  try {
    for (const version of ["v1", "v2"] as const) {
      for (let skip = 0; ; skip += 1000) {
        const res = await fetch(GRAPHQL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ query: queries[version](skip) }),
          signal: AbortSignal.timeout(30_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as any;
        if (json.errors?.length) throw new Error(json.errors[0].message);
        const page = version === "v1" ? json.data?.vaults : json.data?.vaultV2s;
        const items: any[] = page?.items ?? [];
        for (const it of items) {
          const chainId = String(it.chain?.id ?? "");
          const vault = String(it.address ?? "").toLowerCase();
          const underlying = String(it.asset?.address ?? "").toLowerCase();
          if (!/^0x[0-9a-f]{40}$/.test(vault)) continue;
          if (!/^0x[0-9a-f]{40}$/.test(underlying)) continue;
          const seed = out.get(chainId) ?? {
            vaults: [],
            newest: { v1: 0, v2: 0 },
          };
          const name = typeof it.name === "string" ? it.name.trim() : "";
          seed.vaults.push({
            vault,
            underlying,
            ...(name ? { name } : {}),
            version,
          });
          seed.newest[version] = Math.max(
            seed.newest[version],
            Number(it.creationBlockNumber) || 0,
          );
          out.set(chainId, seed);
        }
        const total = Number(page?.pageInfo?.countTotal ?? 0);
        if (items.length < 1000 || skip + 1000 >= total) break;
      }
    }
  } catch (err) {
    console.warn(
      `Morpho factory vaults: GraphQL seed failed (${(err as Error).message})`,
    );
    return undefined;
  }
  return out;
}

/** Head block and seconds per block, from two headers 1,000 blocks apart. */
async function headAndBlockTime(
  chainId: string,
): Promise<{ head?: number; blockSeconds?: number }> {
  for (let rpcId = 0; rpcId < 3; rpcId++) {
    try {
      const client: any = getEvmClientUniversal({ chain: chainId, rpcId });
      const head: bigint = await client.getBlockNumber();
      const [a, b] = await Promise.all([
        client.getBlock({ blockNumber: head }),
        client.getBlock({ blockNumber: head - 1_000n }),
      ]);
      const seconds = Number(a.timestamp - b.timestamp) / 1_000;
      return {
        head: Number(head),
        blockSeconds: seconds > 0 ? seconds : undefined,
      };
    } catch {
      // next RPC
    }
  }
  return {};
}

// ─── The run ─────────────────────────────────────────────────────────────────

const HOLDER_ABI = parseAbi([
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
]);

const unwrap = (r: unknown) =>
  r && typeof r === "object" && "result" in (r as any) ? (r as any).result : r;

/** Lowercased addresses of the `vaults` someone other than 0x…dEaD holds. */
async function readActive(
  chainId: string,
  vaults: MorphoTypeVault[],
): Promise<Set<string>> {
  const active = new Set<string>();
  if (vaults.length === 0) return active;
  try {
    const res = (await multicallRetryUniversal({
      chain: chainId,
      calls: vaults.flatMap((v) => [
        { address: v.vault, name: "totalSupply", args: [] },
        { address: v.vault, name: "balanceOf", args: [DEAD] },
      ]),
      abi: HOLDER_ABI,
      allowFailure: true,
    })) as unknown[];
    vaults.forEach((v, i) => {
      const supply = unwrap(res[2 * i]);
      const dead = unwrap(res[2 * i + 1]);
      if (
        isActiveVault(
          typeof supply === "bigint" ? supply : undefined,
          typeof dead === "bigint" ? dead : undefined,
        )
      )
        active.add(v.vault.toLowerCase());
    });
  } catch (err) {
    console.warn(
      `  chain ${chainId}: holder read failed, ${vaults.length} vaults stay dormant: ${(err as Error).message}`,
    );
  }
  return active;
}

export interface FactoryVaultRunOptions {
  /** Only these chains (default: every Morpho API chain). */
  chains?: string[];
  /** Also scan each factory's whole history (see the header). */
  full?: boolean;
}

/**
 * One run over every Morpho API chain: returns the new published file and
 * scan state. Reads both from disk; writes nothing.
 */
export async function runFactoryVaultScan(
  opts: FactoryVaultRunOptions = {},
): Promise<{ vaults: FactoryVaultsFile; state: FactoryScanState }> {
  const addresses: Record<string, any> = readJsonFile(ADDRESSES_FILE);
  const vaults: FactoryVaultsFile = readOr(FACTORY_VAULTS_FILE, {});
  const state: FactoryScanState = {
    scannedTo: {},
    dormant: {},
    ...readOr(FACTORY_SCAN_STATE_FILE, {}),
  };
  const filter = opts.chains?.length ? new Set(opts.chains) : null;
  const chains = MORPHO_API_CHAIN_IDS.filter(
    (c) => (!filter || filter.has(c)) && factoriesFor(c, addresses).length > 0,
  );

  // Chains with a factory no cursor covers yet are seeded from GraphQL.
  const unseeded = chains.filter((c) =>
    factoriesFor(c, addresses).some((f) => !state.scannedTo[c]?.[f.address]),
  );
  const seeds = await fetchGraphqlSeed(unseeded);

  await Promise.all(
    chains.map(async (chainId) => {
      const candidates: MorphoTypeVault[] = [];
      const cursors = { ...(state.scannedTo[chainId] ?? {}) };
      const seed = seeds?.get(chainId);
      // Per factory kind, the block GraphQL covers up to. A kind GraphQL has
      // no vault of is NOT seeded: its factory takes a full scan instead.
      const seedFrom: Partial<Record<"v1" | "v2", number>> = {};
      if (seed && unseeded.includes(chainId)) {
        candidates.push(...seed.vaults);
        const { head, blockSeconds } = await headAndBlockTime(chainId);
        for (const kind of ["v1", "v2"] as const) {
          if (seed.newest[kind] > 0)
            seedFrom[kind] = seedCursor(seed.newest[kind], head, blockSeconds);
        }
      }

      const scans = factoriesFor(chainId, addresses).map(async (f) => {
        const cursor = cursors[f.address] ?? seedFrom[f.kind];
        const scan =
          f.kind === "v1"
            ? fetchMorphoVaultsByEvents
            : fetchMorphoVaultV2ByEvents;
        const label = `chain ${chainId} ${f.kind} ${f.address}`;
        try {
          let scannedTo: bigint | undefined;
          const onScanned = (b: bigint) => (scannedTo = b);
          const found = await withTimeout(
            scan(chainId, f.address, {
              onScanned,
              ...(cursor !== undefined
                ? { fromBlock: BigInt(cursor) - REORG_MARGIN_BLOCKS }
                : {}),
            }),
            SCAN_TIMEOUT_MS,
          );
          if (cursor === undefined && found.length === 0) {
            // A full scan that saw nothing proves nothing (pruned node).
            console.warn(`  ${label}: full scan found 0 vaults, cursor unset`);
            return;
          }
          candidates.push(...found);
          if (scannedTo !== undefined) {
            cursors[f.address] = Math.max(
              cursors[f.address] ?? 0,
              Number(scannedTo),
            );
          }
          console.log(
            `  ${label}: ${found.length} vaults from ${cursor ?? "deploy"} to ${scannedTo ?? "?"}`,
          );
        } catch (err) {
          // GraphQL covers everything up to the seed block, so a seeded
          // factory keeps that cursor even when its first scan fails: the
          // next run resumes from it without needing GraphQL again.
          if (cursors[f.address] === undefined && cursor !== undefined)
            cursors[f.address] = cursor;
          console.warn(
            `  ${label}: scan failed, resumes from ${cursors[f.address] ?? "deploy"}: ${firstLine(err)}`,
          );
        }
        if (opts.full && cursor !== undefined) {
          try {
            const all = await withTimeout(
              scan(chainId, f.address),
              FULL_SCAN_TIMEOUT_MS,
            );
            candidates.push(...all);
            console.log(`  ${label}: full scan ${all.length} vaults`);
          } catch (err) {
            console.warn(`  ${label}: full scan failed: ${firstLine(err)}`);
          }
        }
      });
      await Promise.all(scans);

      const known = new Set(
        (vaults[chainId] ?? []).map((v) => v.vault.toLowerCase()),
      );
      const fresh = dedupe(candidates).filter(
        (v) => !known.has(v.vault.toLowerCase()),
      );
      const { kept } = await dropStubUnderlyings(chainId, fresh);
      const toCheck = dedupe([...(state.dormant[chainId] ?? []), ...kept]);
      const active = await readActive(chainId, toCheck);
      const merged = mergeChain(
        vaults[chainId] ?? [],
        state.dormant[chainId] ?? [],
        dedupe([
          ...kept,
          ...candidates.filter((v) => known.has(v.vault.toLowerCase())),
        ]),
        active,
      );
      const added = merged.published.length - (vaults[chainId]?.length ?? 0);
      if (merged.published.length) vaults[chainId] = merged.published;
      if (merged.dormant.length) state.dormant[chainId] = merged.dormant;
      else delete state.dormant[chainId];
      if (Object.keys(cursors).length) state.scannedTo[chainId] = cursors;
      console.log(
        `  chain ${chainId}: +${added} published (${merged.published.length}), ${merged.dormant.length} dormant`,
      );
    }),
  );

  return { vaults: sortKeys(vaults), state: sortState(state) };
}

/**
 * One factory's scan may take this long. A scan stuck on a slow RPC must not
 * hold up the daily run; it resumes from its cursor tomorrow. (The timed-out
 * scan itself is abandoned, not cancelled: the job exits when it is done.)
 */
const SCAN_TIMEOUT_MS = 4 * 60_000;
/**
 * A `--full` scan (manual, CLI only) walks years of blocks at whatever span the
 * RPC allows; at 4 minutes Polygon, Optimism, Monad and World Chain all timed
 * out mid-walk on 2026-12-08, even run one chain at a time.
 */
const FULL_SCAN_TIMEOUT_MS = 20 * 60_000;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

const firstLine = (err: unknown) =>
  String((err as Error)?.message ?? err).split("\n")[0];

function dedupe(list: MorphoTypeVault[]): MorphoTypeVault[] {
  const out = new Map<string, MorphoTypeVault>();
  for (const v of list) {
    const key = v.vault.toLowerCase();
    const prev = out.get(key);
    out.set(key, prev ? { ...prev, ...v, name: v.name || prev.name } : v);
  }
  return [...out.values()];
}

function readOr<T>(path: string, fallback: T): T {
  try {
    return readJsonFile(path) as T;
  } catch {
    return fallback;
  }
}

function sortKeys<T>(obj: Record<string, T>): Record<string, T> {
  return Object.fromEntries(
    Object.entries(obj).sort(([a], [b]) => Number(a) - Number(b)),
  );
}

function sortState(state: FactoryScanState): FactoryScanState {
  return {
    scannedTo: sortKeys(
      Object.fromEntries(
        Object.entries(state.scannedTo).map(([c, m]) => [c, sortKeys(m)]),
      ),
    ),
    dormant: sortKeys(state.dormant),
  };
}

/** The daily `update:dataset` entry. */
export class MorphoFactoryVaultsUpdater {
  name = "Morpho Factory Vaults";
  defaults = {};

  async fetchData(): Promise<{ [file: string]: any }> {
    const { vaults, state } = await runFactoryVaultScan();
    return {
      [FACTORY_VAULTS_FILE]: vaults,
      [FACTORY_SCAN_STATE_FILE]: state,
    };
  }

  // The run already merged with what is on disk.
  mergeData(_old: any, data: any): any {
    return data;
  }
}
