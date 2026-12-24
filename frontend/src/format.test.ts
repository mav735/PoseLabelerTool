import { describe, expect, it } from "vitest";
import { ago, duration, human, parseNumber, parseRepo, plural, share } from "./format";

describe("human", () => {
  it("scales bytes", () => expect([human(0), human(4), human(1536)]).toEqual(["—", "4 B", "1.5 KB"]));
});

describe("duration", () => {
  it.each([[0, "0 s"], [45, "45 s"], [90, "2 min"], [4078, "1 h 8 min"],
    [7200, "2 h"], [3 * 86400, "3 days"]])("%s s is %s", (s, text) => expect(duration(s)).toBe(text));
});

describe("ago", () => {
  const now = Date.parse("2026-12-23T12:00:00Z");
  it.each([["2026-12-23T11:59:30Z", "just now"], ["2026-12-23T12:00:20Z", "just now"],
    ["2026-12-23T11:55:00Z", "5 min ago"], ["2026-12-23T09:00:00+00:00", "3 h ago"],
    ["2026-12-20T12:00:00Z", "3 days ago"]])("%s was %s", (at, text) => expect(ago(at, now)).toBe(text));
});

describe("plural", () => {
  it("agrees with the number", () =>
    expect([plural(1, "pair"), plural(1204, "pair"), plural(2, "person", "people")])
      .toEqual(["1 pair", "1,204 pairs", "2 people"]));
});

describe("share", () => {
  it.each([[9, 50, "18%"], [0, 50, "0%"], [50, 50, "100%"], [1, 400, "<1%"], [399, 400, ">99%"], [0, 0, "–"]])(
    "%i of %i is %s", (n, of, text) => expect(share(n, of)).toBe(text));
});

describe("parseNumber", () => {
  it.each([["0,3", 0.3], ["0.3", 0.3], [" 3 ", 3], [".5", 0.5]])("reads %s", (t, n) =>
    expect(parseNumber(t)).toBe(n));
  it.each(["", " ", "abc", "0,3x", "1,000.5", "-1", "1e3", "Infinity", "0x10"])("refuses %j", (t) =>
    expect(parseNumber(t)).toBeNaN());
});

describe("parseRepo", () => {
  it("leaves owner/name alone", () => expect(parseRepo(" anna/poses ")).toEqual({ repo: "anna/poses" }));
  it.each(["https://huggingface.co/datasets/anna/poses", "huggingface.co/datasets/anna/poses/",
    "https://hf.co/datasets/anna/poses?row=3", "https://huggingface.co/datasets/anna/poses/tree/main",
    "https://huggingface.co/datasets/anna/poses#readme"])(
    "takes the repo out of %s", (url) => expect(parseRepo(url)).toEqual({ repo: "anna/poses" }));
  it("keeps the branch of a branch page", () =>
    expect(parseRepo("https://huggingface.co/datasets/anna/poses/tree/dev"))
      .toEqual({ repo: "anna/poses", revision: "dev" }));
  it("hands anything else to the server as typed", () =>
    expect(parseRepo("https://huggingface.co/anna/model")).toEqual({ repo: "https://huggingface.co/anna/model" }));
});
