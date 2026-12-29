import { DataUpdater } from "../types.js";
import { mergeData } from "../utils.js";
import { classifyCompoundV2Oracles } from "./compound-v2/classifyOracles.js";
import { carryForward } from "./oracle-classifier/carryForward.js";

const oraclesClassifiedFile = "./data/compound-v2-oracles-classified.json";

export class CompoundV2OracleDataUpdater implements DataUpdater {
  name = "Compound V2 Oracle Classification";

  async fetchData(): Promise<Partial<any>> {
    const data = await classifyCompoundV2Oracles();
    return { [oraclesClassifiedFile]: data };
  }

  /** Delisted cTokens drop out; an unreadable feed keeps its entry. */
  mergeData(oldData: any, data: any, _fileKey: string): Partial<any> {
    const guard = { identity: ["oracle", "source", "assetSymbol"], staticPrice: true };
    return mergeData(carryForward(oldData, data, guard), {});
  }

  defaults = {};
}
