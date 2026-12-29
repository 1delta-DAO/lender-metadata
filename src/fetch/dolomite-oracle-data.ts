import { DataUpdater } from "../types.js";
import { mergeData } from "../utils.js";
import { classifyDolomiteOracles } from "./dolomite/classifyOracles.js";
import { carryForward } from "./oracle-classifier/carryForward.js";

const oraclesClassifiedFile = "./data/dolomite-oracles-classified.json";

export class DolomiteOracleDataUpdater implements DataUpdater {
  name = "Dolomite Oracle Classification";

  async fetchData(): Promise<Partial<any>> {
    const data = await classifyDolomiteOracles();
    return { [oraclesClassifiedFile]: data };
  }

  /** Delisted markets drop out; an unreadable feed keeps its entry. */
  mergeData(oldData: any, data: any, _fileKey: string): Partial<any> {
    const guard = { identity: ["oracle", "source", "assetSymbol"], staticPrice: true };
    return mergeData(carryForward(oldData, data, guard), {});
  }

  defaults = {};
}
