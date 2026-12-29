import { describe, expect, it } from "vitest";
import { findDataLoss } from "./check-dataset.js";
import { keepKnownPauses } from "./fetch/compound-v2.js";

const rows = (n: number) => Array.from({ length: n }, (_, i) => `0x${i}`);

describe("findDataLoss", () => {
  it("holds when a small lender or chain vanishes from a large file", () => {
    const before = { BIG: { "1": rows(1000) }, SMALL: { "1": rows(1), "56": rows(1) } };
    expect(findDataLoss("data/x.json", before, { BIG: before.BIG })).toEqual([
      "data/x.json: /SMALL disappeared",
    ]);
    // emptied counts as gone, not just a deleted key
    expect(
      findDataLoss("data/x.json", before, { ...before, SMALL: { "1": rows(1), "56": [] } })
    ).toEqual(["data/x.json: /SMALL/56 disappeared"]);
  });

  it("holds a shrink above the limit, but lets fixed-maturity books roll off", () => {
    const before = { "1": rows(100) };
    const after = { "1": rows(80) };
    expect(findDataLoss("data/euler-vaults.json", before, after)).toHaveLength(1);
    expect(findDataLoss("data/midnight-markets.json", before, after)).toEqual([]);
    expect(findDataLoss("data/midnight-markets.json", before, { "1": rows(50) })).toHaveLength(1);
  });

  it("passes additions and small shrinks", () => {
    const before = { "1": rows(100) };
    expect(findDataLoss("data/x.json", before, { "1": rows(120), "56": rows(3) })).toEqual([]);
    expect(findDataLoss("data/x.json", before, { "1": rows(97) })).toEqual([]);
  });
});

describe("keepKnownPauses", () => {
  const merge = (old: object, now: object) =>
    keepKnownPauses(
      { WE_PIGGY: { "1": [{ cToken: "0xa", underlying: "0xb", ...old }] } },
      { WE_PIGGY: { "1": [{ cToken: "0xa", underlying: "0xb", ...now }] } }
    ).WE_PIGGY["1"][0];

  it("keeps a known pause through a failed read, per flag", () => {
    expect(merge({ mintPaused: true, borrowPaused: true }, { mintPaused: false })).toEqual({
      cToken: "0xa",
      underlying: "0xb",
      mintPaused: false,
      borrowPaused: true,
    });
  });

  it("does not repeat an old `false` it could not re-read", () => {
    expect(merge({ mintPaused: false, borrowPaused: false }, {})).toEqual({
      cToken: "0xa",
      underlying: "0xb",
    });
  });
});
