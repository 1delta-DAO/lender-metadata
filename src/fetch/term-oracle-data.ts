import { DataUpdater } from "../types.js";
import { mergeData } from "../utils.js";
import { carryForward } from "./oracle-classifier/carryForward.js";
import { classifyTermOracles } from "./term/classifyOracles.js";

const oraclesClassifiedFile = "./data/term-finance-oracles-classified.json";

export class TermOracleDataUpdater implements DataUpdater {
  name = "Term Finance Oracle Classification";

  async fetchData(): Promise<Partial<any>> {
    const data = await classifyTermOracles();
    return { [oraclesClassifiedFile]: data };
  }

  /** Tokens of matured repos drop out; an unreadable feed keeps its entry. */
  mergeData(oldData: any, data: any, _fileKey: string): Partial<any> {
    const guard = { identity: ["source", "assetSymbol"], staticPrice: true };
    return mergeData(carryForward(oldData, data, guard), {});
  }

  defaults = {};
}
