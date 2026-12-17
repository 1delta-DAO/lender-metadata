import { readFileSync } from "fs";
import {
  multicallRetryUniversal,
  getEvmClientUniversal,
} from "@1delta/providers";
import { DataUpdater } from "../../types.js";
import { mergeData as deepMergeData } from "../../utils.js";

// ============================================================================
// Twyne market registry.
//
// Twyne is a CREDIT DELEGATION layer over Aave V3, Euler V2 and Morpho Blue —
// capital never leaves the underlying protocol. A market is a whitelisted
// triple `(intermediateVault, targetVault, targetAsset)`:
//
//   * the INTERMEDIATE ("credit") vault is an unmodified Euler EVK EVault whose
//     asset is a RECEIPT token — `eWETH` on the Euler side, a Twyne ERC-20
//     wrapper around an Aave `aToken` on the Aave side — or, on the Morpho
//     side, the RAW collateral token of the Morpho market (Morpho collateral
//     has no receipt). Credit-LPs deposit there and their idle borrowing power
//     is what borrowers reserve;
//   * `targetVault` is where the debt is taken (an Euler eVault, the Aave V3
//     Pool, or the Morpho Blue singleton) and `targetAsset` is what is
//     borrowed. A Morpho market is whitelisted by MARKET ID
//     (`T_SetAllowedMorphoMarket`), and its loan token is the target asset.
//
// WHY THIS GENERATOR EXISTS: the roster is NOT discoverable by a getter.
// `VaultManager` keeps `isIntermediateVault` / `isAllowedTargetAssets` as
// un-enumerable mappings and governance whitelists by multisig, so the ONLY
// complete source is the event log — `T_SetIntermediateVault`,
// `T_AddAllowedTargetVault`, `T_AddAllowedTargetVaultAsset` — replayed in order
// (a later `T_SetIntermediateVault(iv, false)` retires a vault) and then
// verified on-chain. Everything published here is re-checked against the chain;
// an event that no longer verifies is dropped.
//
// Two things this scan gets right that the DOCS do not:
//   * the on-chain-addresses page lists THREE intermediate vaults; SIX are
//     registered;
//   * it lists a deleverage operator (`0x229fE10b…`) that has not been used —
//     every live leverage-down runs through `0x37d5c87b…`, which the page does
//     not mention at all. Both are carried in config, the live one first.
//
// LTV IS A BAND, NOT A NUMBER. Each position picks its own `twyneLiqLTV`,
// bounded by `extLiqLTV * externalLiqBuffer <= chosen <= maxTwyneLTVs`. Both
// bounds are governance-set with a linear ramp-down, and the EXTERNAL bound
// moves on its own — Aave's PT eMode thresholds ramp as a PT ages. So the
// values written here are a SNAPSHOT for display and validation; a consumer
// sizing a real action must re-read them.
//
// VAULTMANAGER v5 (found 2026-12-15): both bounds are keyed by
// `(intermediateVault, targetAsset)`, no longer by the intermediate vault alone
// — one credit vault now backs markets with different ceilings (wstETH / WETH
// 98 %, wstETH / USDC 92 %). The 1-argument getters are GONE, and a failed read
// here is `undefined` or `'0x'`, which `Number()` turns into NaN. So the bounds
// come from `liqParams(iv, asset)` and a market whose bounds do not decode
// FAILS THE CHAIN (the previous roster stays) instead of publishing NaN.
// ============================================================================

const MARKETS_FILE = "./data/twyne-markets.json";
const LABELS_FILE = "./data/lender-labels.json";
const CONFIG_FILE = "./config/twyne.json";

/** `VaultType` as the factory's enum orders it. */
const VAULT_TYPE = { EULER_V2: 0, AAVE_V3: 1, MORPHO: 2 } as const;
type VaultTypeName = keyof typeof VAULT_TYPE;

const VENUE_NAME: Record<VaultTypeName, string> = {
  EULER_V2: "Euler V2",
  AAVE_V3: "Aave V3",
  MORPHO: "Morpho",
};

const DISPLAY = { TWYNE: { name: "Twyne", short: "Twyne" } } as const;

type TwyneChainCfg = {
  evc: string;
  collateralVaultFactory: string;
  vaultManager: string;
  oracleRouter?: string;
  aavePool?: string;
  /** Morpho Blue singleton — the target vault of every Morpho-side market. */
  morpho?: string;
  /**
   * First block to scan the VaultManager's events from. Set it on chains whose
   * RPCs cap the `eth_getLogs` range (Arbitrum: 10M blocks) — the scan then
   * walks `[startBlock, head]` in chunks instead of one full-history request.
   */
  startBlock?: number;
  /** Chunk size for that walk. Default 5M blocks. */
  logChunk?: number;
  /**
   * A keyless endpoint known to serve that walk, tried first (after the
   * `TWYNE_RPC_URL*` env pins). The shared rotation's Arbitrum endpoints all
   * refused it; the chain's own `arb1.arbitrum.io/rpc` serves 10M-block ranges.
   */
  logRpc?: string;
  [k: string]: any;
};
type TwyneConfig = Record<string, Record<string, TwyneChainCfg>>;

const VAULT_MANAGER_EVENTS = [
  {
    type: "event",
    name: "T_SetIntermediateVault",
    inputs: [
      { name: "intermediateVault", type: "address", indexed: true },
      { name: "value", type: "bool", indexed: false },
    ],
  },
  {
    type: "event",
    name: "T_AddAllowedTargetVault",
    inputs: [
      { name: "intermediateVault", type: "address", indexed: true },
      { name: "targetVault", type: "address", indexed: true },
    ],
  },
  {
    type: "event",
    name: "T_AddAllowedTargetVaultAsset",
    inputs: [
      { name: "intermediateVault", type: "address", indexed: true },
      { name: "targetVault", type: "address", indexed: true },
      { name: "targetAsset", type: "address", indexed: true },
    ],
  },
  {
    type: "event",
    name: "T_SetAllowedMorphoMarket",
    inputs: [
      { name: "targetVault", type: "address", indexed: true },
      { name: "intermediateVault", type: "address", indexed: true },
      { name: "marketId", type: "bytes32", indexed: true },
      { name: "set", type: "bool", indexed: false },
    ],
  },
] as const;

const READ_ABI = [
  // EVK intermediate vault
  { type: "function", name: "asset", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "name", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  { type: "function", name: "interestRateModel", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  // Twyne aToken wrapper
  { type: "function", name: "aToken", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  // Pendle PT (only present when the collateral underlying is a PT)
  { type: "function", name: "expiry", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  // VaultManager
  {
    type: "function",
    name: "isIntermediateVault",
    stateMutability: "view",
    inputs: [{ type: "address" }],
    outputs: [{ type: "bool" }],
  },
  {
    type: "function",
    name: "isAllowedTargetVault",
    stateMutability: "view",
    inputs: [{ type: "address" }, { type: "address" }],
    outputs: [{ type: "bool" }],
  },
  {
    type: "function",
    name: "isAllowedTargetAssets",
    stateMutability: "view",
    inputs: [{ type: "address" }, { type: "address" }, { type: "address" }],
    outputs: [{ type: "bool" }],
  },
  {
    // `(externalLiqBuffer, maxTwyneLiqLTV, borrowBuffer)`, all 1e4, the first
    // two already RAMPED to now. Keyed by (intermediateVault, targetAsset).
    type: "function",
    name: "liqParams",
    stateMutability: "view",
    inputs: [{ type: "address" }, { type: "address" }],
    outputs: [{ type: "uint16" }, { type: "uint16" }, { type: "uint16" }],
  },
  {
    type: "function",
    name: "isAllowedMorphoMarket",
    stateMutability: "view",
    inputs: [{ type: "address" }, { type: "address" }, { type: "bytes32" }],
    outputs: [{ type: "bool" }],
  },
  // Morpho Blue
  {
    type: "function",
    name: "idToMarketParams",
    stateMutability: "view",
    inputs: [{ type: "bytes32" }],
    outputs: [
      { name: "loanToken", type: "address" },
      { name: "collateralToken", type: "address" },
      { name: "oracle", type: "address" },
      { name: "irm", type: "address" },
      { name: "lltv", type: "uint256" },
    ],
  },
  // CollateralVaultFactory
  {
    type: "function",
    name: "collateralVaultBeacon",
    stateMutability: "view",
    inputs: [{ type: "address" }],
    outputs: [{ type: "address" }],
  },
  {
    type: "function",
    name: "categoryId",
    stateMutability: "view",
    inputs: [{ type: "address" }, { type: "address" }, { type: "address" }],
    outputs: [{ type: "uint8" }],
  },
] as const;

function readConfig(): TwyneConfig {
  try {
    return JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
  } catch {
    return {};
  }
}

const lower = (a: string) => a.toLowerCase();

/** `TWYNE_<chainId>_<INTERMEDIATE_VAULT>_<TARGET_ASSET>`, hex upper-cased. */
const marketKey = (chainId: string, iv: string, targetAsset: string) =>
  `TWYNE_${chainId}_${iv.replace(/^0x/i, "").toUpperCase()}_${targetAsset
    .replace(/^0x/i, "")
    .toUpperCase()}`;

/**
 * Replay the VaultManager's whitelist events into the live triple set.
 *
 * Order matters: `T_SetIntermediateVault(iv, false)` retires an intermediate
 * vault and every triple under it, so the events cannot be treated as a set.
 */
async function scanTriples(
  chainId: string,
  vaultManager: string,
  startBlock?: number,
  logChunk?: number,
  logRpc?: string,
) {
  let logs: any[] = [];
  let lastErr: any;

  // A FULL-HISTORY, topic-filtered `eth_getLogs` in one request is exactly what
  // most free endpoints refuse — and they refuse it in three different ways:
  // `Method not found`, a range cap, or (worst) an EMPTY result with no error.
  // So rotate widely, treat an empty result as a failure rather than an answer,
  // and let an operator pin a known-good archival endpoint. `TWYNE_RPC_URL_<chainId>`
  // wins, then `TWYNE_RPC_URL`, then the shared provider rotation.
  const pinned =
    process.env[`TWYNE_RPC_URL_${chainId}`] ??
    process.env.TWYNE_RPC_URL ??
    logRpc;
  const clients: any[] = [];
  if (pinned) {
    const { createPublicClient, http } = await import("viem");
    clients.push(createPublicClient({ transport: http(pinned) }));
  }
  for (let rpcId = 0; rpcId < 8; rpcId++) {
    try {
      clients.push(getEvmClientUniversal({ chain: chainId, rpcId }));
    } catch {
      /* fewer RPCs configured than probed — not an error */
    }
  }

  for (const client of clients) {
    try {
      if (startBlock === undefined) {
        logs = await client.getLogs({
          address: vaultManager as any,
          events: VAULT_MANAGER_EVENTS as any,
          fromBlock: 0n,
          toBlock: "latest",
        });
      } else {
        // Range-capped chain: walk it — ONE EVENT PER REQUEST. Arbitrum's own
        // endpoint allows 10M blocks for a single value per topic position and
        // only 100k once topic0 is an OR-list, so the four events are four
        // walks, merged back into log order afterwards (the replay below is
        // order-sensitive). An EMPTY CHUNK is legitimate here (the whitelist is
        // written a handful of times), so only the TOTAL is judged, and one
        // failed chunk discards this endpoint's whole walk — a roster replayed
        // from a history with a hole in it is wrong.
        const head = await client.getBlockNumber();
        const step = BigInt(logChunk ?? 5_000_000);
        const walked: any[] = [];
        for (const event of VAULT_MANAGER_EVENTS) {
          for (let from = BigInt(startBlock); from <= head; from += step) {
            const to = from + step - 1n > head ? head : from + step - 1n;
            walked.push(
              ...(await client.getLogs({
                address: vaultManager as any,
                event: event as any,
                fromBlock: from,
                toBlock: to,
              })),
            );
          }
        }
        walked.sort((x, y) =>
          x.blockNumber === y.blockNumber
            ? Number(x.logIndex) - Number(y.logIndex)
            : x.blockNumber < y.blockNumber
              ? -1
              : 1,
        );
        logs = walked;
      }
      if (logs.length) break;
      lastErr = new Error("empty result (endpoint silently truncated the range)");
    } catch (e) {
      lastErr = e;
      logs = [];
    }
  }
  if (!logs.length) {
    throw new Error(
      `Twyne: VaultManager whitelist scan returned nothing across ${clients.length} endpoints (${
        (lastErr as any)?.details ??
          (lastErr as any)?.shortMessage ??
          (lastErr as any)?.message ??
          "empty result"
      }). Refusing to publish an empty roster.`,
    );
  }

  const activeIvs = new Set<string>();
  const targetVaults = new Map<string, Set<string>>(); // iv -> targetVaults
  const triples = new Map<string, { iv: string; tv: string; asset: string }>();
  // Morpho markets are whitelisted by id and — unlike the other two lists —
  // can be switched OFF again by a later event.
  const morphoMarkets = new Map<string, { iv: string; tv: string; marketId: string }>();

  for (const log of logs) {
    const a = log.args ?? {};
    if (log.eventName === "T_SetIntermediateVault") {
      const iv = lower(a.intermediateVault);
      if (a.value) activeIvs.add(iv);
      else activeIvs.delete(iv);
    } else if (log.eventName === "T_AddAllowedTargetVault") {
      const iv = lower(a.intermediateVault);
      if (!targetVaults.has(iv)) targetVaults.set(iv, new Set());
      targetVaults.get(iv)!.add(lower(a.targetVault));
    } else if (log.eventName === "T_AddAllowedTargetVaultAsset") {
      const iv = lower(a.intermediateVault);
      const tv = lower(a.targetVault);
      triples.set(`${iv}|${tv}|${lower(a.targetAsset)}`, {
        iv,
        tv,
        asset: lower(a.targetAsset),
      });
    } else if (log.eventName === "T_SetAllowedMorphoMarket") {
      const iv = lower(a.intermediateVault);
      const tv = lower(a.targetVault);
      const key = `${iv}|${tv}|${lower(a.marketId)}`;
      if (a.set) morphoMarkets.set(key, { iv, tv, marketId: lower(a.marketId) });
      else morphoMarkets.delete(key);
    }
  }

  // An Euler-side market whitelists only the (iv, targetVault) PAIR — the debt
  // asset is the target vault's own asset, so no `…TargetVaultAsset` event is
  // ever emitted for it. Fold those pairs in, resolving the asset on chain.
  const eulerPairs: { iv: string; tv: string }[] = [];
  const morphoPairs = new Set(
    [...morphoMarkets.values()].map((m) => `${m.iv}|${m.tv}`),
  );
  for (const [iv, tvs] of targetVaults) {
    for (const tv of tvs) {
      const alreadyTripled = [...triples.values()].some(
        (t) => t.iv === iv && t.tv === tv,
      );
      // A Morpho pair is no Euler pair: its target vault is the singleton,
      // which has no `asset()`.
      if (!alreadyTripled && !morphoPairs.has(`${iv}|${tv}`))
        eulerPairs.push({ iv, tv });
    }
  }

  return {
    activeIvs,
    triples: [...triples.values()],
    eulerPairs,
    morphoMarkets: [...morphoMarkets.values()],
  };
}

async function fetchChain(chainId: string, cfg: TwyneChainCfg) {
  const { activeIvs, triples, eulerPairs, morphoMarkets } = await scanTriples(
    chainId,
    cfg.vaultManager,
    cfg.startBlock,
    cfg.logChunk,
    cfg.logRpc,
  );

  // NOTE `multicallRetryUniversal` returns RAW VALUES (undefined on failure),
  // not viem's `{ status, result }` wrappers — a failed read is `undefined`.
  // …and on some endpoints the empty word `'0x'`, which is truthy and which
  // `Number()` turns into NaN. Hence the typed guards below.
  const ok = (v: any) => v !== undefined && v !== null && v !== "0x";
  const isAddress = (v: any): v is string =>
    typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);
  /** A decoded 1e4-scaled value, or undefined — never NaN. */
  const bps = (v: any): number | undefined => {
    if (!ok(v)) return undefined;
    const n = Number(v);
    return Number.isInteger(n) && n >= 0 && n <= 10_000 ? n : undefined;
  };

  // Resolve the Euler pairs' debt asset (= the target eVault's own asset).
  const eulerAssets = eulerPairs.length
    ? ((await multicallRetryUniversal({
        chain: chainId,
        calls: eulerPairs.map((p) => ({
          address: p.tv,
          name: "asset",
          args: [],
        })),
        abi: READ_ABI,
        allowFailure: true,
      })) as any[])
    : [];

  // Resolve each whitelisted Morpho market id to its params. The loan token is
  // the target asset; the rest is what `createMorphoCollateralVault` takes.
  const morphoParams = morphoMarkets.length
    ? ((await multicallRetryUniversal({
        chain: chainId,
        calls: morphoMarkets.map((m) => ({
          address: m.tv,
          name: "idToMarketParams",
          args: [m.marketId],
        })),
        abi: READ_ABI,
        allowFailure: true,
      })) as any[])
    : [];

  type MorphoParams = {
    loanToken: string;
    collateralToken: string;
    oracle: string;
    irm: string;
    lltv: string;
  };
  type Candidate = {
    iv: string;
    tv: string;
    asset: string;
    vaultType: VaultTypeName;
    morphoMarketId?: string;
    morphoMarketParams?: MorphoParams;
  };
  const candidates: Candidate[] = [
    ...triples.map((t) => ({
      iv: t.iv,
      tv: t.tv,
      asset: t.asset,
      // Only the Aave integration whitelists a (vault, asset) pair — the Pool
      // serves many assets, an eVault serves exactly one.
      vaultType: "AAVE_V3" as const,
    })),
    ...eulerPairs.flatMap((p, i) => {
      const a = eulerAssets[i];
      const asset = typeof a === "string" ? lower(a) : undefined;
      // No asset means the target vault did not answer `asset()` — drop the
      // pair rather than publishing a market with an unknown debt token.
      return asset
        ? [{ iv: p.iv, tv: p.tv, asset, vaultType: "EULER_V2" as const }]
        : [];
    }),
    ...morphoMarkets.flatMap((m, i) => {
      const p = morphoParams[i];
      // viem returns a multi-output read as an array.
      const [loanToken, collateralToken, oracle, irm, lltv] = Array.isArray(p)
        ? p
        : [p?.loanToken, p?.collateralToken, p?.oracle, p?.irm, p?.lltv];
      if (
        typeof loanToken !== "string" ||
        typeof collateralToken !== "string" ||
        /^0x0{40}$/i.test(loanToken) ||
        lltv === undefined
      )
        return [];
      return [
        {
          iv: m.iv,
          tv: m.tv,
          asset: lower(loanToken),
          vaultType: "MORPHO" as const,
          morphoMarketId: m.marketId,
          morphoMarketParams: {
            loanToken: lower(loanToken),
            collateralToken: lower(collateralToken),
            oracle: lower(oracle),
            irm: lower(irm),
            lltv: BigInt(lltv).toString(),
          },
        },
      ];
    }),
  ].filter((c) => activeIvs.has(c.iv));

  if (!candidates.length) return undefined;

  // --- verify every candidate on chain, and enrich -------------------------
  const ivs = [...new Set(candidates.map((c) => c.iv))];
  const ivReads = (await multicallRetryUniversal({
    chain: chainId,
    calls: ivs.flatMap((iv) => [
      { address: iv, name: "asset", args: [] },
      { address: iv, name: "symbol", args: [] },
      { address: iv, name: "interestRateModel", args: [] },
      { address: cfg.vaultManager, name: "isIntermediateVault", args: [iv] },
    ]),
    abi: READ_ABI,
    allowFailure: true,
  })) as any[];

  const ivInfo = new Map<string, any>();
  ivs.forEach((iv, i) => {
    const o = i * 4;
    ivInfo.set(iv, {
      collateralAsset: isAddress(ivReads[o]) ? lower(ivReads[o]) : undefined,
      symbol: ivReads[o + 1],
      irm: isAddress(ivReads[o + 2]) ? lower(ivReads[o + 2]) : undefined,
      registered: ivReads[o + 3] === true,
    });
  });

  // Collateral asset → its underlying (+ the aToken it wraps, on Aave).
  const collAssets = [
    ...new Set(
      [...ivInfo.values()].map((v) => v.collateralAsset).filter(Boolean),
    ),
  ] as string[];
  const collReads = (await multicallRetryUniversal({
    chain: chainId,
    calls: collAssets.flatMap((c) => [
      { address: c, name: "asset", args: [] },
      { address: c, name: "aToken", args: [] },
      { address: c, name: "symbol", args: [] },
    ]),
    abi: READ_ABI,
    allowFailure: true,
  })) as any[];
  const collInfo = new Map<string, any>();
  collAssets.forEach((c, i) => {
    const o = i * 3;
    collInfo.set(c, {
      underlying: isAddress(collReads[o]) ? lower(collReads[o]) : undefined,
      // Only the Aave wrapper answers this; an eToken does not, and its
      // `undefined` is how we tell the two integrations apart downstream.
      aToken: isAddress(collReads[o + 1]) ? lower(collReads[o + 1]) : undefined,
      symbol: collReads[o + 2],
    });
  });

  // Underlyings: maturity (PT collateral) — absent on wstETH/WETH, which is
  // the signal that the market is NOT fixed-term.
  const underlyings = [
    ...new Set([...collInfo.values()].map((v) => v.underlying).filter(Boolean)),
  ] as string[];
  const maturityReads = (await multicallRetryUniversal({
    chain: chainId,
    calls: underlyings.flatMap((u) => [
      { address: u, name: "expiry", args: [] },
      { address: u, name: "symbol", args: [] },
    ]),
    abi: READ_ABI,
    allowFailure: true,
  })) as any[];
  const underInfo = new Map<string, any>();
  underlyings.forEach((u, i) => {
    const o = i * 2;
    underInfo.set(u, {
      // A positive integer only: `Number('0x')` is NaN and NaN is truthy
      // enough to be written, never to be compared.
      maturity:
        ok(maturityReads[o]) && Number(maturityReads[o]) > 0
          ? Number(maturityReads[o])
          : undefined,
      symbol: maturityReads[o + 1],
    });
  });

  // The DEBT asset's symbol. A Twyne market is a PAIR — one credit vault backs
  // several debt assets (the Euler eWETH vault backs USDC, USDT and WBTC) — so
  // a label built from the collateral alone names three different markets
  // identically, and a user picking one cannot tell what they would be
  // borrowing. This is the earn-identity rule applied to the lender side.
  const targetAssets = [...new Set(candidates.map((c) => c.asset))];
  const targetReads = (await multicallRetryUniversal({
    chain: chainId,
    calls: targetAssets.map((a) => ({ address: a, name: "symbol", args: [] })),
    abi: READ_ABI,
    allowFailure: true,
  })) as any[];
  const targetSymbol = new Map<string, string | undefined>();
  targetAssets.forEach((a, i) => {
    targetSymbol.set(lower(a), ok(targetReads[i]) ? String(targetReads[i]) : undefined);
  });

  // Per-candidate: still whitelisted? eMode category? beacon for the target?
  // And the LTV bounds, which v5 keys by (intermediateVault, targetAsset).
  const PER = 4;
  const perMarket = (await multicallRetryUniversal({
    chain: chainId,
    calls: candidates.flatMap((c) => {
      const coll = ivInfo.get(c.iv)?.collateralAsset ?? c.iv;
      const beacon = {
        address: cfg.collateralVaultFactory,
        name: "collateralVaultBeacon",
        args: [c.tv],
      };
      const params = {
        address: cfg.vaultManager,
        name: "liqParams",
        args: [c.iv, c.asset],
      };
      if (c.vaultType === "AAVE_V3")
        return [
          {
            address: cfg.vaultManager,
            name: "isAllowedTargetAssets",
            args: [c.iv, c.tv, c.asset],
          },
          {
            address: cfg.collateralVaultFactory,
            name: "categoryId",
            args: [c.tv, coll, c.asset],
          },
          beacon,
          params,
        ];
      if (c.vaultType === "MORPHO")
        return [
          {
            address: cfg.vaultManager,
            name: "isAllowedMorphoMarket",
            args: [c.tv, c.iv, c.morphoMarketId],
          },
          beacon,
          beacon,
          params,
        ];
      return [
        {
          address: cfg.vaultManager,
          name: "isAllowedTargetVault",
          args: [c.iv, c.tv],
        },
        beacon,
        beacon,
        params,
      ];
    }),
    abi: READ_ABI,
    allowFailure: true,
  })) as any[];

  const markets: any[] = [];
  candidates.forEach((c, i) => {
    const o = i * PER;
    const allowed = perMarket[o] === true;
    const iv = ivInfo.get(c.iv);
    if (!allowed || !iv?.registered || !iv.collateralAsset) return;
    const coll = collInfo.get(iv.collateralAsset) ?? {};
    // Morpho collateral has no receipt layer: the credit vault's asset IS the
    // market's collateral token, and whatever its own `asset()` answers (a
    // savings share answers ITS underlying) is not something a position holds.
    const underlying =
      c.vaultType === "MORPHO" ? iv.collateralAsset : coll.underlying;
    if (
      c.vaultType === "MORPHO" &&
      c.morphoMarketParams!.collateralToken !== iv.collateralAsset
    ) {
      // The vault initializer requires this equality (`AssetMismatch`), so a
      // whitelisted market that fails it can never be opened.
      console.log(
        `Twyne: chain ${chainId}: Morpho market ${c.morphoMarketId} collateral ` +
          `${c.morphoMarketParams!.collateralToken} != credit vault asset ${iv.collateralAsset} — dropped`,
      );
      return;
    }
    if (!underlying) return;
    const und = underInfo.get(underlying);
    const undSymbol = c.vaultType === "MORPHO" ? coll.symbol : und?.symbol;

    // THE BOUNDS. An undecodable answer fails the chain: the alternative that
    // shipped before was `Number('0x')` = NaN in the roster, which the fetcher
    // reads as "no band" and drops the market.
    const lp = perMarket[o + 3];
    const externalLiqBuffer = bps(Array.isArray(lp) ? lp[0] : undefined);
    const maxTwyneLiqLTV = bps(Array.isArray(lp) ? lp[1] : undefined);
    const borrowBuffer = bps(Array.isArray(lp) ? lp[2] : undefined);
    if (externalLiqBuffer === undefined || maxTwyneLiqLTV === undefined) {
      throw new Error(
        `Twyne: chain ${chainId}: liqParams(${c.iv}, ${c.asset}) did not decode ` +
          `(${String(lp)}). Refusing to publish a roster without LTV bounds.`,
      );
    }
    // A whitelisted triple with no ceiling set is not a market yet (governance
    // whitelists first and sets the bounds later) — and a 0 ceiling would
    // publish a band no LTV can satisfy.
    if (maxTwyneLiqLTV === 0) {
      console.log(
        `Twyne: chain ${chainId}: ${c.iv} / ${c.asset} has no max LTV set — skipped`,
      );
      return;
    }

    markets.push({
      key: marketKey(chainId, c.iv, c.asset),
      vaultType: c.vaultType,
      intermediateVault: c.iv,
      targetVault: c.tv,
      targetAsset: c.asset,
      collateralAsset: iv.collateralAsset,
      underlyingAsset: underlying,
      ...(coll.aToken && c.vaultType === "AAVE_V3" ? { aToken: coll.aToken } : {}),
      // 0 is a real answer on Aave: NO eMode, the plain reserve threshold
      // applies (wstETH / USDC). It must be published, not dropped.
      ...(c.vaultType === "AAVE_V3" && bps(perMarket[o + 1]) !== undefined
        ? { categoryId: Number(perMarket[o + 1]) }
        : {}),
      ...(c.vaultType === "MORPHO"
        ? {
            morphoMarketId: c.morphoMarketId,
            morphoMarketParams: c.morphoMarketParams,
          }
        : {}),
      ...(isAddress(perMarket[o + 2]) ? { beacon: lower(perMarket[o + 2]) } : {}),
      maxTwyneLiqLTV,
      externalLiqBuffer,
      ...(borrowBuffer !== undefined ? { borrowBuffer } : {}),
      ...(iv.irm ? { creditIrm: iv.irm } : {}),
      // Present ONLY when the collateral is fixed-term. Its absence is
      // meaningful: it says the market has no maturity, not that we failed to
      // read one.
      ...(c.vaultType !== "MORPHO" && und?.maturity
        ? { collateralMaturity: und.maturity }
        : {}),
      symbol: undSymbol ?? coll.symbol ?? iv.symbol,
      // COLLATERAL / DEBT, then the external venue.
      //
      // Collateral first, deliberately, and the opposite of `llamalend-markets`
      // (`crvUSD / WETH` = borrowed / collateral): a LlamaLend market is
      // identified by what it lends, a Twyne market by the CREDIT VAULT it
      // reserves from — which is the collateral side, and is what the market
      // key is built out of. Flipping it here would make the label disagree
      // with the key.
      //
      // The debt half is what makes the label an IDENTITY: without it the three
      // Euler eWETH markets are all "WETH / Euler V2".
      name: `${undSymbol ?? coll.symbol ?? "?"} / ${
        targetSymbol.get(lower(c.asset)) ?? "?"
      } · ${VENUE_NAME[c.vaultType]}`,
    });
  });

  // D1's guard: the key drops the target vault, which is safe only while no two
  // triples share (intermediateVault, targetAsset). Fail loudly rather than
  // publish a roster where one key means two different debt venues.
  const byKey = new Map<string, string>();
  for (const m of markets) {
    // The Morpho market id is part of a Morpho market's identity.
    const triple = `${m.intermediateVault}|${m.targetVault}|${m.targetAsset}|${m.morphoMarketId ?? ""}`;
    const seen = byKey.get(m.key);
    if (seen && seen !== triple) {
      throw new Error(
        `Twyne: key ${m.key} maps to two triples (${seen} / ${triple}). ` +
          `The target vault must go back into the key.`,
      );
    }
    byKey.set(m.key, triple);
  }

  return { markets };
}

export class TwyneUpdater implements DataUpdater {
  name = "twyne";
  defaults = {};

  async fetchData(): Promise<{ [file: string]: any }> {
    const config = readConfig();
    const result: Record<string, Record<string, any>> = {};
    const names: Record<string, string> = {};
    const shortNames: Record<string, string> = {};

    for (const [lender, chains] of Object.entries(config)) {
      const disp = DISPLAY[lender as keyof typeof DISPLAY] ?? DISPLAY.TWYNE;
      for (const [chainId, cfg] of Object.entries(chains)) {
        if (!cfg?.vaultManager || !cfg?.collateralVaultFactory) continue;
        try {
          const data = await fetchChain(chainId, cfg);
          if (!data || data.markets.length === 0) {
            console.log(`Twyne: chain ${chainId}: no markets survived`);
            continue;
          }
          (result[lender] ??= {})[chainId] = data;
          for (const m of data.markets) {
            names[m.key] = `${disp.name} ${m.name}`;
            shortNames[m.key] = disp.short;
          }
          const fixedTerm = data.markets.filter(
            (m: any) => m.collateralMaturity,
          ).length;
          console.log(
            `Twyne: chain ${chainId}: ${data.markets.length} markets ` +
              `(${fixedTerm} fixed-term collateral), ` +
              `${new Set(data.markets.map((m: any) => m.intermediateVault)).size} credit vaults`,
          );
        } catch (e) {
          // Never publish a partial roster: a failed scan must leave the
          // previous, known-good rows in place (mergeData keeps them).
          console.log(
            `Twyne: chain ${chainId} failed —`,
            (e as any)?.message ?? e,
          );
        }
      }
      names[lender] = disp.name;
      shortNames[lender] = disp.short;
    }

    return { [MARKETS_FILE]: result, [LABELS_FILE]: { names, shortNames } };
  }

  /**
   * Replace per lender+chain when the scan returned markets; keep the previous
   * roster otherwise. With no built-in seed in data-sdk, publishing an empty
   * chain would take the whole lender dark on a transient RPC failure.
   */
  mergeData(oldData: any, data: any, fileKey?: string): any {
    if (fileKey === LABELS_FILE || fileKey === CONFIG_FILE) {
      return deepMergeData(oldData ?? {}, data ?? {});
    }
    const merged: Record<string, Record<string, any>> = { ...(oldData ?? {}) };
    for (const [lender, chains] of Object.entries(
      (data ?? {}) as Record<string, Record<string, any>>,
    )) {
      merged[lender] = { ...(merged[lender] ?? {}) };
      for (const [chainId, chainData] of Object.entries(chains)) {
        if ((chainData as any)?.markets?.length) {
          merged[lender][chainId] = chainData;
        }
      }
    }
    return merged;
  }
}
