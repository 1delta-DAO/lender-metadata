import { DataUpdater } from "../types.js";
import { mergeData } from "../utils.js";
import { carryForward } from "./oracle-classifier/carryForward.js";
import {
  classifyAaveOracles,
  classifyAaveV4Oracles,
} from "./aave/classifyOracles.js";

const aaveClassifiedFile = "./data/aave-oracles-classified.json";
const aaveV4ClassifiedFile = "./data/aave-v4-oracles-classified.json";

/** A reserve's price source, and the pair its description names. */
const guard = { identity: ["source", "assetSymbol"], staticPrice: true };

export class AaveOracleDataUpdater implements DataUpdater {
  name = "Aave Oracle Classification";

  async fetchData(): Promise<Partial<any>> {
    const data = await classifyAaveOracles();
    return { [aaveClassifiedFile]: data };
  }

  mergeData(oldData: any, data: any, _fileKey: string): Partial<any> {
    return mergeData(carryForward(oldData, data, guard), {});
  }

  defaults = {};
}

export class AaveV4OracleDataUpdater implements DataUpdater {
  name = "Aave V4 Oracle Classification";

  async fetchData(): Promise<Partial<any>> {
    const data = await classifyAaveV4Oracles();
    return { [aaveV4ClassifiedFile]: data };
  }

  mergeData(oldData: any, data: any, _fileKey: string): Partial<any> {
    return mergeData(carryForward(oldData, data, guard), {});
  }

  defaults = {};
}
