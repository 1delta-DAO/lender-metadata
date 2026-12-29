import { DataUpdater } from "../types.js";
import { mergeData } from "../utils.js";
import { classifyLiquityOracles } from "./liquity/classifyOracles.js";
import { carryForward } from "./oracle-classifier/carryForward.js";

const oraclesClassifiedFile = "./data/liquity-oracles-classified.json";

export class LiquityOracleDataUpdater implements DataUpdater {
  name = "Liquity Oracle Classification";

  async fetchData(): Promise<Partial<any>> {
    const data = await classifyLiquityOracles();
    return { [oraclesClassifiedFile]: data };
  }

  /** Delisted branches drop out; an unreadable feed keeps its entry. */
  mergeData(oldData: any, data: any, _fileKey: string): Partial<any> {
    const guard = { identity: ["source", "collSymbol"], staticPrice: true };
    return mergeData(carryForward(oldData, data, guard), {});
  }

  defaults = {};
}
