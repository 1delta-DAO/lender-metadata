import { DataUpdater } from "../types.js";
import { mergeData } from "../utils.js";
import { classifyFluidOracles } from "./fluid/classifyOracles.js";
import { carryForward } from "./oracle-classifier/carryForward.js";

const fluidClassifiedFile = "./data/fluid-oracles-classified.json";

export class FluidOracleDataUpdater implements DataUpdater {
  name = "Fluid Oracle Classification";

  async fetchData(): Promise<Partial<any>> {
    const data = await classifyFluidOracles();
    return { [fluidClassifiedFile]: data };
  }

  mergeData(oldData: any, data: any, _fileKey: string): Partial<any> {
    // The pair is proven by a live rate, so a price that stops resolving on an
    // unchanged oracle is a real signal; the provider name (Sourcify) is not.
    const guard = { identity: ["oracle"], fallbackProvider: "fluid-oracle" };
    return mergeData(carryForward(oldData, data, guard), {});
  }

  defaults = {};
}
