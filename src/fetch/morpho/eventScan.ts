// ============================================================================
// Robust contract-log scanner shared by the on-chain Morpho discovery jobs
// (vaults via a factory's `CreateMetaMorpho`, markets via the core's
// `CreateMarket`).
//
// Strategy: binary-search the contract's deploy block, then request the whole
// post-deploy range in one `getLogs` call and bisect on persistent RPC errors
// (block-range / result-count limits vary widely across chains). Transient
// errors (rate limit / timeout / socket) retry the same range with backoff.
// A per-scan call budget guards against a restrictive RPC bisecting into
// thousands of sequential calls and hanging the job — when exceeded the scan
// throws so the caller can report the chain as failed rather than silently
// returning a truncated result.
// ============================================================================

import type { AbiEvent } from "viem";
import { decodeEventLog, encodeEventTopics } from "viem";
import {
  getEvmClientUniversal,
  getEvmClientWithCustomRpcsUniversal,
} from "@1delta/providers";
import { fetchLogsFromExplorer, hasExplorerLogApi } from "./explorerLogs.js";

// Per-scan getLogs budget. Override with EVENT_SCAN_MAX_CALLS for chains whose
// RPC caps ranges tightly over a long history (more calls = longer but deeper).
// This is a floor: scanContractEvents raises it to comfortably cover the actual
// deploy->head range at the probed chunk size, so a chain with a wide history
// but a modest per-call block cap (e.g. Pharos: 7.5M blocks, 10k/call) still
// completes instead of tripping the guard.
const MAX_LOG_CALLS = Number(process.env.EVENT_SCAN_MAX_CALLS) || 600;
// How many of a chain's configured RPCs to probe for the widest getLogs window.
// The default RPC (rpcId 0) is often the most rate-limited; a fallback frequently
// accepts far larger ranges (Pharos: 500 blocks on rpc.pharos.xyz vs 10k on the
// originstake fallback), turning a 15k-call scan into a ~750-call one.
const MAX_RPCS_TO_PROBE = Number(process.env.EVENT_SCAN_MAX_RPCS) || 4;
// An incremental scan probes further down the list: its probes are single
// tries and it stops at the first RPC that covers the range, while the RPC that
// can serve it is often not among the first four (Polygon: publicnode is 6th
// behind a dead polygon-rpc.com, a 100-block drpc and a 521, 2026-12-08).
const MAX_RPCS_TO_PROBE_INCREMENTAL = 8;
// Small delay before each getLogs call. Public RPCs that accept a wide block
// range (e.g. Pharos' originstake fallback) trip their own circuit breaker when
// hammered with hundreds of back-to-back calls; a light pace avoids that while
// adding only a bounded amount to short scans. Override with EVENT_SCAN_PACE_MS.
const PACE_MS = Number(process.env.EVENT_SCAN_PACE_MS) || 100;
const RETRIES = 4;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Transient = worth retrying the SAME range (rate limit / timeout / socket). */
export function isTransient(err: unknown): boolean {
  const m = String((err as any)?.message ?? err).toLowerCase();
  return (
    m.includes("429") ||
    m.includes("too many request") ||
    m.includes("took too long") ||
    m.includes("timeout") ||
    m.includes("timed out") ||
    m.includes("etimedout") ||
    m.includes("econnreset") ||
    m.includes("socket") ||
    m.includes("fetch failed") ||
    m.includes("network") ||
    // Overload / gateway signals from load-balanced public RPCs — the range is
    // fine, the upstream is momentarily unavailable, so retry (with backoff)
    // rather than bisecting a healthy range into single blocks.
    m.includes("circuit breaker") ||
    m.includes("failsafe") ||
    m.includes("internal error") ||
    m.includes("upstream") ||
    m.includes("502") ||
    m.includes("503") ||
    m.includes("504")
  );
}

/** Retry transient failures with exponential backoff; rethrow otherwise. */
export async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i <= RETRIES; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isTransient(err) || i === RETRIES) throw err;
      await sleep(400 * 2 ** i);
    }
  }
  throw lastErr;
}

/** Lowest block at which `address` has bytecode (its deployment block). */
async function findDeployBlock(client: any, address: string): Promise<bigint> {
  let lo = 0n;
  let hi = await withRetry<bigint>(() => client.getBlockNumber());
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    // Retry transient RPC errors so a 429 isn't misread as "no code here"
    // (which would push the deploy block too late and miss early events).
    const code = await withRetry(() =>
      client.getBytecode({ address, blockNumber: mid }),
    ).catch(() => "0x");
    if (code && code !== "0x") hi = mid;
    else lo = mid + 1n;
  }
  return lo;
}

// Candidate block-range spans, largest first. The biggest that the RPC accepts
// (probed at head) becomes the fixed chunk size for the whole scan.
const SPAN_CANDIDATES = [
  5_000_000n,
  2_000_000n,
  1_000_000n,
  500_000n,
  200_000n,
  100_000n,
  50_000n,
  10_000n,
];
// An incremental scan (`fromBlock` given) covers days, not years, so an RPC
// that caps `eth_getLogs` at a few thousand blocks still finishes it in a few
// dozen calls. A full-history scan at these spans would not, which is why they
// are offered only then.
const INCREMENTAL_SPAN_CANDIDATES = [...SPAN_CANDIDATES, 5_000n, 2_000n, 1_000n];
// Last resort for an incremental scan: every public X Layer RPC answers
// "block range greater than 100 max" (rpc.xlayer.tech, xlayerrpc.okx.com,
// drpc, sentio, thirdweb; measured 2026-12-18), and its explorer is not a
// Blockscout. 99, not 100: a chunk is [from, from + span] inclusive.
const NARROW_SPAN = 99n;
// Narrow chunks run a few at a time (rpc.xlayer.tech serves ~8 getLogs a
// second however many are in flight), and one run covers at most this many.
// At 1 s blocks a day is 864 chunks, about two minutes, and the factory scan
// gives a scan four. A scan that times out keeps its old cursor, so an
// unbounded one would never catch up after a missed night; a bounded one
// returns the block it reached and the next run continues from there.
const NARROW_CONCURRENCY = 6;
const NARROW_MAX_CHUNKS_PER_RUN = 1_200;

/**
 * Largest candidate span `client` accepts for a getLogs call. A full scan
 * probes at head. An incremental scan probes at its START block instead: a
 * node that serves recent logs only (publicnode answers "Archive requests
 * require a personal token" a day back on Unichain) passes a head probe and
 * then fails every chunk. It also tries each span once, no retries, so a slow
 * RPC is skipped rather than waited on.
 */
async function probeSpan(
  client: any,
  address: string,
  event: AbiEvent,
  latest: bigint,
  state: { calls: number },
  spans: readonly bigint[],
  fromBlock?: bigint,
): Promise<bigint | null> {
  // An incremental scan needs no span wider than its own range, and asking
  // for one only costs time (a 5M-block probe can run into a timeout).
  const need = fromBlock !== undefined ? latest - fromBlock : undefined;
  const candidates =
    need === undefined
      ? spans
      : [
          need > 0n ? need : 1n,
          ...spans.filter((s) => s < need),
          ...(need > NARROW_SPAN ? [NARROW_SPAN] : []),
        ];
  for (const span of candidates) {
    let from: bigint;
    let to: bigint;
    if (fromBlock === undefined) {
      from = latest > span ? latest - span : 0n;
      to = latest;
    } else {
      from = fromBlock;
      to = fromBlock + span > latest ? latest : fromBlock + span;
    }
    const call = () =>
      client.getLogs({ address, event, fromBlock: from, toBlock: to });
    try {
      state.calls++;
      await (fromBlock === undefined ? withRetry(call) : call());
      return span;
    } catch {
      // range rejected (or too many results) — try a smaller span
    }
  }
  // Even the smallest candidate was rejected: this RPC is unusable for the scan.
  return null;
}

/**
 * Probe up to MAX_RPCS_TO_PROBE of the chain's configured RPCs and return the
 * client that accepts the widest getLogs window, plus that span. Different RPCs
 * for the same chain can differ by 20x in their per-call block-range cap, and
 * the default (rpcId 0) is frequently the most restrictive.
 *
 * Throws if none of the probed RPCs can serve even the smallest candidate span.
 */
async function pickWidestRpc(
  chainId: string,
  address: string,
  event: AbiEvent,
  state: { calls: number },
  spans: readonly bigint[],
  fromBlock?: bigint,
): Promise<{ client: any; latest: bigint; span: bigint }> {
  let best: { client: any; latest: bigint; span: bigint } | null = null;
  let lastErr: unknown;

  // Per-chain RPC override (comma-separated) for chains whose provider-configured
  // RPC is rate-limited/unusable — e.g. `EVENT_SCAN_RPCS_2818=https://rpc.morphl2.io`.
  // Probed first; if it serves a range it's used outright.
  const override = process.env[`EVENT_SCAN_RPCS_${chainId}`];
  if (override) {
    const rpcs = override.split(",").map((s) => s.trim()).filter(Boolean);
    try {
      const client = getEvmClientWithCustomRpcsUniversal({ chain: chainId, rpcs } as any);
      const latest = await withRetry<bigint>(() => client.getBlockNumber());
      const span = await probeSpan(
        client,
        address,
        event,
        latest,
        state,
        spans,
        fromBlock,
      );
      if (span != null) return { client, latest, span };
    } catch (err) {
      lastErr = err; // fall through to the configured RPCs
    }
  }

  const maxRpcs =
    fromBlock === undefined ? MAX_RPCS_TO_PROBE : MAX_RPCS_TO_PROBE_INCREMENTAL;
  for (let rpcId = 0; rpcId < maxRpcs; rpcId++) {
    let client: any;
    let latest: bigint;
    try {
      client = getEvmClientUniversal({ chain: chainId, rpcId });
      latest = await withRetry<bigint>(() => client.getBlockNumber());
    } catch (err) {
      lastErr = err;
      continue; // RPC unreachable — try the next one
    }
    const span = await probeSpan(
      client,
      address,
      event,
      latest,
      state,
      spans,
      fromBlock,
    );
    if (span != null && (!best || span > best.span)) {
      best = { client, latest, span };
      // A wide span (>= 100k), or one covering the whole incremental range,
      // is plenty; stop probing to save calls.
      if (span >= 100_000n) break;
      // An incremental range this RPC covers in a few dozen calls is fine too:
      // probing the next RPC can cost more than the scan (slow public RPCs
      // retry every timeout).
      if (fromBlock !== undefined && (latest - fromBlock) / span <= 50n) break;
    }
  }
  if (!best) {
    throw new Error(
      `no usable RPC for chain ${chainId} (none served a getLogs range)` +
        (lastErr ? `: ${String((lastErr as any)?.message ?? lastErr)}` : ""),
    );
  }
  return best;
}

/**
 * Scan [from, to] for `event` logs. Transient errors retry the same range;
 * persistent errors bisect (bounded by the shared call budget). Used per fixed
 * chunk, so bisection rarely triggers.
 */
async function scanChunk(
  client: any,
  address: string,
  event: AbiEvent,
  from: bigint,
  to: bigint,
  onLog: (log: any) => void,
  state: { calls: number; budget: number },
): Promise<void> {
  if (state.calls >= state.budget) {
    throw new Error(`getLogs call budget (${state.budget}) exceeded`);
  }
  let logs: any[];
  try {
    state.calls++;
    if (PACE_MS > 0) await sleep(PACE_MS);
    logs = (await withRetry(() =>
      client.getLogs({ address, event, fromBlock: from, toBlock: to }),
    )) as any[];
  } catch (err) {
    if (to <= from) throw err; // single block already failing: real error
    const mid = (from + to) / 2n;
    await scanChunk(client, address, event, from, mid, onLog, state);
    await scanChunk(client, address, event, mid + 1n, to, onLog, state);
    return;
  }
  for (const l of logs) onLog(l);
}

export interface ScanOptions {
  /**
   * Scan from this block instead of the contract's deploy block: an
   * INCREMENTAL scan, resumed from a cursor. It skips the deploy-block search,
   * which is what fails on a pruned node (a full scan there "succeeds" over an
   * empty recent range: Arbitrum and Unichain returned 0 vaults that way on
   * 2026-12-08), and it accepts narrower `eth_getLogs` spans.
   */
  fromBlock?: bigint;
}

/**
 * Invoke `onLog` for every `event` log emitted by `address` on `chainId`, from
 * the contract's deploy block (or `opts.fromBlock`) to head. Probes the RPC's
 * max block-range once, then walks fixed chunks of that size. Throws if the
 * chain's RPC is unreachable or too restrictive to scan within the call
 * budget — callers should catch per-chain and continue.
 *
 * Resolves to the last block scanned (`toBlock`), the cursor to resume from.
 * The explorer path reads the whole index in one request and returns no
 * `toBlock`.
 */
export async function scanContractEvents(
  chainId: string,
  address: string,
  event: AbiEvent,
  onLog: (log: any) => void,
  opts: ScanOptions = {},
): Promise<{ toBlock?: bigint }> {
  // Chains whose node cannot serve this scan read the same events out of the
  // explorer's index instead — one request, whole history. See explorerLogs.ts
  // for why the node path fails on each of them; the short version is that a
  // PRUNED node breaks `findDeployBlock` below, and a scan anchored near head
  // then completes cleanly having seen nothing.
  if (hasExplorerLogApi(chainId)) {
    const topic0 = encodeEventTopics({ abi: [event] })[0] as string;
    const logs = await fetchLogsFromExplorer(
      chainId,
      address,
      topic0,
      opts.fromBlock,
    );
    for (const log of logs) {
      const { args } = decodeEventLog({
        abi: [event],
        topics: log.topics as [`0x${string}`, ...`0x${string}`[]],
        data: log.data as `0x${string}`,
      });
      onLog({ args, blockNumber: BigInt(log.blockNumber) });
    }
    return {};
  }

  const incremental = opts.fromBlock !== undefined;
  const state = { calls: 0, budget: MAX_LOG_CALLS };
  const { client, latest, span } = await pickWidestRpc(
    chainId,
    address,
    event,
    state,
    incremental ? INCREMENTAL_SPAN_CANDIDATES : SPAN_CANDIDATES,
    opts.fromBlock,
  );
  const deploy = incremental
    ? opts.fromBlock! < 0n
      ? 0n
      : opts.fromBlock!
    : await findDeployBlock(client, address);

  // Raise the call budget so a wide history at a modest chunk size still
  // completes: chunks are fixed-size and only bisect on error, so the call
  // count is ~range/span; give it 3x headroom for retries/bisection.
  const chunksNeeded = Number((latest - deploy) / (span + 1n)) + 1;
  state.budget = Math.max(MAX_LOG_CALLS, Math.ceil(chunksNeeded * 3));

  if (span <= NARROW_SPAN && latest - deploy > span) {
    const ranges: [bigint, bigint][] = [];
    for (
      let from = deploy;
      from <= latest && ranges.length < NARROW_MAX_CHUNKS_PER_RUN;
      from += span + 1n
    )
      ranges.push([from, from + span > latest ? latest : from + span]);
    const reached = ranges[ranges.length - 1][1];
    for (let i = 0; i < ranges.length; i += NARROW_CONCURRENCY) {
      // Logs are handed on in block order, whatever order the calls return.
      const found = await Promise.all(
        ranges.slice(i, i + NARROW_CONCURRENCY).map(async ([from, to]) => {
          const logs: any[] = [];
          await scanChunk(client, address, event, from, to, (l) => logs.push(l), state);
          return logs;
        }),
      );
      for (const logs of found) for (const l of logs) onLog(l);
    }
    return { toBlock: reached };
  }

  for (let from = deploy; from <= latest; from += span + 1n) {
    const to = from + span > latest ? latest : from + span;
    await scanChunk(client, address, event, from, to, onLog, state);
  }
  return { toBlock: latest };
}
