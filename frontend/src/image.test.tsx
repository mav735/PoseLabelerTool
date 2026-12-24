import { beforeEach, describe, it, expect, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { useImage } from "./image";

const made: { url: string; onload: () => void; onerror: () => void }[] = [];
vi.stubGlobal("Image", class {
  url = "";
  onload = () => {};
  onerror = () => {};
  set src(url: string) { this.url = url; made.push(this); }
});

const seen: { url: string; status: string; shows?: string }[] = [];
let ahead: (url: string) => void, retry: () => void;
function Probe({ url }: { url: string }) {
  const { picture, ...more } = useImage(url);
  ({ ahead, retry } = more);
  seen.push({ url, status: picture.status, shows: (picture.img as { url: string } | null)?.url });
  return null;
}
const last = () => seen[seen.length - 1];

beforeEach(() => { made.length = 0; seen.length = 0; });

describe("useImage", () => {
  it("never shows one picture for the address of another, not even for one render", async () => {
    const { rerender } = render(<Probe url="a" />);
    await act(async () => made[0].onload());
    expect(last()).toEqual({ url: "a", status: "ready", shows: "a" });
    rerender(<Probe url="b" />);
    expect(seen.filter((s) => s.shows && s.shows !== s.url)).toEqual([]);
    expect(last().status).toBe("loading");
  });

  it("a late answer for the address before changes nothing", async () => {
    const { rerender } = render(<Probe url="a" />);
    rerender(<Probe url="b" />);
    await act(async () => made[1].onload());
    await act(async () => made[0].onload());
    expect(last()).toEqual({ url: "b", status: "ready", shows: "b" });
    await act(async () => made[0].onerror());
    expect(last().status).toBe("ready");
  });

  it("shows a picture loaded in advance at once, and the one before again without loading", async () => {
    const { rerender } = render(<Probe url="a" />);
    await act(async () => made[0].onload());
    ahead("b"); ahead("b");
    await act(async () => made[1].onload());
    seen.length = 0;
    rerender(<Probe url="b" />);
    rerender(<Probe url="a" />);
    expect(new Set(seen.map((s) => s.status))).toEqual(new Set(["ready"]));
    expect(made).toHaveLength(2);
  });

  it("goes on with a picture that is still on its way", async () => {
    const { rerender } = render(<Probe url="a" />);
    ahead("b");
    rerender(<Probe url="b" />);
    expect(last().status).toBe("loading");
    expect(made).toHaveLength(2);
    await act(async () => made[1].onload());
    expect(last()).toEqual({ url: "b", status: "ready", shows: "b" });
  });

  it("tries again after a failure, also one in advance", async () => {
    const { rerender } = render(<Probe url="a" />);
    ahead("b");
    await act(async () => { made[0].onerror(); made[1].onerror(); });
    expect(last().status).toBe("failed");
    act(() => retry());
    expect(last().status).toBe("loading");
    rerender(<Probe url="b" />);
    expect(made.map((m) => m.url)).toEqual(["a", "b", "a", "b"]);
  });
});
