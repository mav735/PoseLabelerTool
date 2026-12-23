import { describe, it, expect, vi } from "vitest";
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
function Probe({ url }: { url: string }) {
  const { picture } = useImage(url);
  seen.push({ url, status: picture.status, shows: (picture.img as { url: string } | null)?.url });
  return null;
}
const last = () => seen[seen.length - 1];

describe("useImage", () => {
  it("never shows one picture for the address of another, not even for one render", () => {
    const { rerender } = render(<Probe url="a" />);
    act(() => made[0].onload());
    expect(last()).toEqual({ url: "a", status: "ready", shows: "a" });
    rerender(<Probe url="b" />);
    expect(seen.filter((s) => s.shows && s.shows !== s.url)).toEqual([]);
    expect(last().status).toBe("loading");
  });

  it("a late answer for the address before changes nothing", () => {
    made.length = 0;
    const { rerender } = render(<Probe url="a" />);
    rerender(<Probe url="b" />);
    act(() => made[1].onload());
    act(() => made[0].onload());
    expect(last()).toEqual({ url: "b", status: "ready", shows: "b" });
    act(() => made[0].onerror());
    expect(last().status).toBe("ready");
  });
});
