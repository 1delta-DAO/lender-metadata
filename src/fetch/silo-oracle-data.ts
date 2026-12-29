import { DataUpdater } from "../types.js";
import { mergeData } from "../utils.js";
import { carryForward } from "./oracle-classifier/carryForward.js";
import { classifySiloOracles } from "./silo/classifyOracles.js";

const siloClassifiedFile = "./data/silo-oracles-classified.json";

export class SiloOracleDataUpdater implements DataUpdater {
  name = "Silo Oracle Classification";

  async fetchData(): Promise<Partial<any>> {
    const data = await classifySiloOracles();
    return { [siloClassifiedFile]: data };
  }

  mergeData(oldData: any, data: any, _fileKey: string): Partial<any> {
    // Falls back to a live quote, so a price that stops resolving can be real.
    const guard = { identity: ["quoteToken", "numeraire"], fallbackProvider: "silo-oracle" };
    return mergeData(carryForward(oldData, data, guard), {});
  }

  defaults = {};
}
