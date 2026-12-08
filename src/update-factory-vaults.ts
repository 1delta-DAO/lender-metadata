// ============================================================================
// Refresh data/morpho-factory-vaults.json and its scan state (see
// src/fetch/morpho/factoryVaults.ts). `update:dataset` runs the same scan
// daily; this entry takes arguments:
//
//   tsx src/update-factory-vaults.ts [chainId ...] [--full]
//
// `--full` adds a full-history scan per factory, for chains whose nodes serve
// one. It finds the vaults GraphQL never indexed. On 2026-12-08 it completed
// on Ethereum, Arbitrum (+12 vaults), Polygon (+4), Optimism (+2) and Katana;
// run Polygon / Optimism one chain at a time (each took several minutes). No
// public RPC finished it on Base, HyperEVM, Unichain, Tempo, Arc, 988, Monad
// or World Chain (20 min timeout).
// ============================================================================

import { writeTextIfChanged } from "./io.js";
import {
  FACTORY_SCAN_STATE_FILE,
  FACTORY_VAULTS_FILE,
  runFactoryVaultScan,
} from "./fetch/morpho/factoryVaults.js";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const full = args.includes("--full");
  const chains = args.filter((a) => /^\d+$/.test(a));
  const { vaults, state } = await runFactoryVaultScan({ chains, full });
  for (const [file, data] of [
    [FACTORY_VAULTS_FILE, vaults],
    [FACTORY_SCAN_STATE_FILE, state],
  ] as const) {
    const result = await writeTextIfChanged(
      file,
      JSON.stringify(data, null, 2) + "\n",
    );
    console.log(`${file}: ${result}`);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
