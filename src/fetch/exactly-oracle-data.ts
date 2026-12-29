import { DataUpdater } from "../types.js";
import { mergeData } from "../utils.js";
import { classifyExactlyOracles } from "./exactly/classifyOracles.js";
import { carryForward } from "./oracle-classifier/carryForward.js";

const oraclesClassifiedFile = "./data/exactly-oracles-classified.json";

export class ExactlyOracleDataUpdater implements DataUpdater {
  name = "Exactly Oracle Classification";

  async fetchData(): Promise<Partial<any>> {
    const data = await classifyExactlyOracles();
    return { [oraclesClassifiedFile]: data };
  }

  /** Delisted markets drop out; an unreadable feed keeps its entry. */
  mergeData(oldData: any, data: any, _fileKey: string): Partial<any> {
    const guard = { identity: ["source", "assetSymbol"], staticPrice: true };
    return mergeData(carryForward(oldData, data, guard), {});
  }

  defaults = {};
}
