import { DataManager } from "./data-manager.js";
import { MorphoBlueUpdater } from "./fetch/morpho/morpho.js";
import { MorphoOracleDataUpdater } from "./fetch/morpho-oracle-data.js";
import { AaveUpdater } from "./fetch/aave.js";
import { CompoundV3Updater } from "./fetch/compound-v3.js";
import { InitUpdater } from "./fetch/init.js";
import { CompoundV2Updater } from "./fetch/compound-v2.js";
import { EulerUpdater } from "./fetch/euler.js";
import { AaveV4Updater } from "./fetch/aave-v4.js";
import { AaveV4PeripheralsUpdater } from "./fetch/aave-v4-peripherals.js";
import { SiloV2Updater } from "./fetch/silo-v2.js";
import { SiloV3Updater } from "./fetch/silo-v3.js";
import { FluidUpdater } from "./fetch/fluid/fluid.js";
import { GearboxUpdater } from "./fetch/gearbox/gearbox.js";
import { DolomiteUpdater } from "./fetch/dolomite.js";
import { MidnightUpdater } from "./fetch/midnight/midnight.js";
import { TermMarketsUpdater } from "./fetch/term/term.js";
import { TellerPoolsUpdater } from "./fetch/teller-pools-data.js";
import { TellerOracleDataUpdater } from "./fetch/teller-oracle-data.js";
import { InverseUpdater } from "./fetch/inverse/inverse.js";
import { ResupplyLabelsUpdater } from "./fetch/resupply/labels.js";
import { ResupplyConfigUpdater } from "./fetch/resupply/config.js";
import { FlexConfigUpdater } from "./fetch/flex/config.js";
import { MorphoFactoryVaultsUpdater } from "./fetch/morpho/factoryVaults.js";
// ============================================================================
// Usage Examples & Main Function
// ============================================================================
async function main() {
    const manager = new DataManager();
    // Register updaters
    manager.registerUpdater(new MorphoBlueUpdater());
    manager.registerUpdater(new MorphoOracleDataUpdater());
    manager.registerUpdater(new AaveUpdater());
    manager.registerUpdater(new CompoundV3Updater());
    manager.registerUpdater(new CompoundV2Updater());
    manager.registerUpdater(new InitUpdater());
    manager.registerUpdater(new EulerUpdater());
    manager.registerUpdater(new AaveV4Updater());
    manager.registerUpdater(new AaveV4PeripheralsUpdater());
    manager.registerUpdater(new SiloV2Updater());
    manager.registerUpdater(new SiloV3Updater());
    manager.registerUpdater(new FluidUpdater());
    manager.registerUpdater(new GearboxUpdater());
    // Dolomite: single cross-margin pool per chain. Reads the governance-assigned
    // marketId → token map on-chain (getNumMarkets + getMarketTokenAddress) into
    // config/dolomite-margin.json. See src/fetch/dolomite/README.md.
    manager.registerUpdater(new DolomiteUpdater());
    // Morpho Midnight: fixed-rate order-book markets rebuilt from the Midnight
    // API each run (markets expire). Writes data/midnight-markets.json.
    manager.registerUpdater(new MidnightUpdater());
    // Term Finance: fixed-maturity tri-party repos rebuilt from the Term subgraph
    // each run. Repos EXPIRE and new ones are listed continuously, so a static
    // snapshot goes stale within weeks — matured repos keep being advertised as
    // borrowable while the freshly listed ones (the only ones with an OPEN
    // auction, i.e. the only borrowable ones) are missing entirely. Writes
    // data/term-finance-markets.json AND its labels.
    manager.registerUpdater(new TermMarketsUpdater());
    // Teller: LenderCommitmentGroup pools. Token metadata is read ON-CHAIN
    // because the Teller middleware API has returned wrong tokens/decimals, and
    // the roster changes as pools are deployed — so, like Term, a hand-committed
    // snapshot goes stale. Writes data/teller-pools.json AND its labels; the
    // oracle updater classifies the per-pool DEX TWAP routes.
    manager.registerUpdater(new TellerPoolsUpdater());
    manager.registerUpdater(new TellerOracleDataUpdater());
    // Inverse FiRM: roster from the protocol API, on-chain verified (on-chain
    // wins; failed verification drops the row). Governance adds/pauses markets
    // and mutates CF/minDebt/dailyLimit, and the DBR price snapshot drifts —
    // all refreshed here. Writes data/inverse-markets.json + labels + the
    // config/inverse.json snapshot field.
    manager.registerUpdater(new InverseUpdater());
    // Resupply: no markets file (pairs are discovered on-chain at runtime), but
    // new pairs need labels or they render as raw keys.
    manager.registerUpdater(new ResupplyLabelsUpdater());
    // ...and the deployment row (config/resupply.json), resolved from the
    // registry so a swapper redeploy is picked up here, not by an SDK release.
    manager.registerUpdater(new ResupplyConfigUpdater());
    // Flex: the endorsed-market roster (config/flex.json) + labels, from the
    // Flex Registry, so a newly endorsed market needs no SDK release.
    manager.registerUpdater(new FlexConfigUpdater());
    // Morpho vaults on the Morpho-API chains, from the factories: the Read API
    // lists listed vaults only, and GraphQL (the source of the unlisted ones)
    // is removed 2027-01-31. Incremental from per-factory cursors. Writes
    // data/morpho-factory-vaults.json + its scan state.
    manager.registerUpdater(new MorphoFactoryVaultsUpdater());
    // You can now update from specific sources:
    // await manager.updateFromSource("Morpho Blue Markets", { appendOnly: true });
    await manager.updateAll();
    process.exit(0); // <-- brute force
}
// Run if this is the main module
main().catch((err) => {
    console.error(err);
    process.exit(1);
});
