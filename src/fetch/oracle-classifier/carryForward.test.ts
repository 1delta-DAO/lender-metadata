import { describe, expect, it } from "vitest";
import { carryForward, forEachChain } from "./carryForward.js";

const feed = (source: string | null, priceDescription: string, provider = "chainlink") => ({
  source,
  priceDescription,
  provider,
});
const STATIC = { identity: ["source"], staticPrice: true };
const LIVE = { identity: ["source"], fallbackProvider: "fluid-oracle" };

describe("carryForward", () => {
  it("keeps the previous entry when the feed address could not be read", () => {
    const prev = { "7000": { usdc: feed("0xa", "USDC / USD") } };
    const next = { "7000": { usdc: feed(null, "UNKNOWN", "unknown") } };
    expect(carryForward(prev, next, STATIC)).toEqual(prev);
  });

  it("takes a reconfigured feed even when it is undecoded", () => {
    const prev = { "30": { usdc: feed("0xa", "USDC / USD") } };
    const next = { "30": { usdc: feed("0xb", "UNKNOWN", "unknown") } };
    expect(carryForward(prev, next, STATIC)).toEqual(next);
  });

  it("lets a dead live quote through, but not a blank static description", () => {
    const prev = { "1": { v: feed("0xa", "A / B") } };
    const next = { "1": { v: feed("0xa", "UNKNOWN") } };
    expect(carryForward(prev, next, LIVE)).toEqual(next);
    expect(carryForward(prev, next, STATIC)).toEqual(prev);
  });

  it("keeps a named provider when only the name lookup failed", () => {
    const prev = { "1": { v: feed("0xa", "A / B", "composite") } };
    const next = { "1": { v: feed("0xa", "A / C", "fluid-oracle") } };
    expect(carryForward(prev, next, LIVE)).toEqual({ "1": { v: feed("0xa", "A / C", "composite") } });
  });

  it("keeps chains that are absent or empty, at any depth", () => {
    const entry = { a: feed("0xa", "A / USD") };
    const prev = { FORK: { "1": entry, "10": entry, "56": entry } };
    const next = { FORK: { "1": entry, "10": {} } };
    expect(carryForward(prev, next, STATIC)).toEqual(prev);
  });

  it("drops a delisted entry unless the roster only grows", () => {
    const prev = { "1": { a: feed("0xa", "A / USD"), b: feed("0xb", "B / USD") } };
    const next = { "1": { a: feed("0xa", "A / USD") } };
    expect(carryForward(prev, next, STATIC)).toEqual(next);
    expect(carryForward(prev, next, { ...STATIC, keepMissing: true })).toEqual(prev);
  });
});

describe("forEachChain", () => {
  it("continues past a chain that throws", async () => {
    const seen: string[] = [];
    await forEachChain("test", Object.entries({ a: 1, b: 2, c: 3 }), async (chain, n) => {
      if (n === 2) throw new Error("budget");
      seen.push(chain);
    });
    expect(seen).toEqual(["a", "c"]);
  });
});
