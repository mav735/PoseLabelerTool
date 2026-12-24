import { describe, it, expect, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { keepLatest, useFetched, type Answer } from "./fetched";

describe("keepLatest", () => {
  it("asks once, and has the answer at hand afterwards", async () => {
    const store = keepLatest<number>(2), ask = vi.fn(async () => 7);
    const both = [store.get("a", ask), store.get("a", ask)];
    expect(store.peek("a")).toBeUndefined();
    expect(await Promise.all(both)).toEqual([7, 7]);
    expect(store.peek("a")).toBe(7);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("does not grow: the one not used for longest goes", async () => {
    const store = keepLatest<string>(2);
    for (const key of ["a", "b", "a", "c"]) await store.get(key, async () => key);
    expect(["a", "b", "c"].map(store.peek)).toEqual(["a", undefined, "c"]);
  });

  it("forgets a failure", async () => {
    const store = keepLatest<number>(2);
    await expect(store.get("a", () => Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(await store.get("a", async () => 1)).toBe(1);
  });
});

describe("useFetched", () => {
  const seen: Answer<string>[] = [];
  let ahead: (key: string, get: () => Promise<string>) => void;
  const asked: string[] = [];
  const get = (key: string) => async () => { asked.push(key); return key.toUpperCase(); };
  function Probe({ k }: { k: string | null }) {
    const f = useFetched(k, get(k ?? ""), 3);
    seen.push(f.answer);
    ahead = f.ahead;
    return null;
  }

  it("shows what was fetched in advance without a render in between, and does not ask again", async () => {
    const { rerender } = render(<Probe k="a" />);
    await act(async () => {});
    await act(async () => ahead("b", get("b")));
    seen.length = 0;
    rerender(<Probe k="b" />);
    await act(async () => {});
    expect(new Set(seen.map((a) => a.value))).toEqual(new Set(["B"]));
    expect(asked).toEqual(["a", "b"]);
  });

  it("asks for nothing without a key", async () => {
    asked.length = 0;
    render(<Probe k={null} />);
    await act(async () => {});
    expect(asked).toEqual([]);
  });
});
