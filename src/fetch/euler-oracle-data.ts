import { DataUpdater } from "../types.js";
import { mergeData } from "../utils.js";
import { classifyEulerOracles } from "./euler/classifyOracles.js";
import { carryForward } from "./oracle-classifier/carryForward.js";

const eulerClassifiedFile = "./data/euler-oracles-classified.json";

export class EulerOracleDataUpdater implements DataUpdater {
  name = "Euler Oracle Classification";

  async fetchData(): Promise<Partial<any>> {
    const data = await classifyEulerOracles();
    return { [eulerClassifiedFile]: data };
  }

  mergeData(oldData: any, data: any, _fileKey: string): Partial<any> {
    // EVK vaults are never delisted and their oracle() is immutable, so a vault
    // missing from the run is one whose read failed.
    const guard = { identity: ["adapter", "assetSymbol"], staticPrice: true, keepMissing: true };
    return mergeData(carryForward(oldData, data, guard), {});
  }

  defaults = {};
}
