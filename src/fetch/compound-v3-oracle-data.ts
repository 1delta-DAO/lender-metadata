import { DataUpdater } from "../types.js";
import { mergeData } from "../utils.js";
import { classifyCompoundV3Oracles } from "./compound-v3/classifyOracles.js";
import { carryForward } from "./oracle-classifier/carryForward.js";

const oraclesClassifiedFile = "./data/compound-v3-oracles-classified.json";

export class CompoundV3OracleDataUpdater implements DataUpdater {
  name = "Compound V3 Oracle Classification";

  async fetchData(): Promise<Partial<any>> {
    const data = await classifyCompoundV3Oracles();
    return { [oraclesClassifiedFile]: data };
  }

  /** Delisted assets drop out; an unreadable feed keeps its entry. */
  mergeData(oldData: any, data: any, _fileKey: string): Partial<any> {
    const guard = { identity: ["oracle", "assetSymbol"], staticPrice: true };
    return mergeData(carryForward(oldData, data, guard), {});
  }

  defaults = {};
}
