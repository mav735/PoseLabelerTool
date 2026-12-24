import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { InstanceCard } from "./InstanceCard";

const all2 = Array.from({ length: 15 }, () => 2);
function card(props: Partial<Parameters<typeof InstanceCard>[0]> = {}) {
  const on = { onSelect: vi.fn(), onZoom: vi.fn() };
  render(<InstanceCard label="Player 1" vs={all2} selected={false} {...on} {...props} />);
  return on;
}

describe("InstanceCard", () => {
  it("renders label, vis count, and 15 dots", () => {
    card();
    expect(screen.getByText("Player 1")).toBeInTheDocument();
    expect(screen.getByText("15/15")).toBeInTheDocument();
    expect(document.querySelectorAll(".dot")).toHaveLength(15);
  });

  it("names every dot and its visibility", () => {
    card({ vs: [2, 1, 0, ...all2.slice(3)] });
    expect(screen.getByTitle("Head: visible")).toBeInTheDocument();
    expect(screen.getByTitle("Chest: occluded")).toBeInTheDocument();
    expect(screen.getByTitle("Pelvis: absent")).toBeInTheDocument();
  });

  it("is a button that selects, and zooms on a double click", async () => {
    const { onSelect, onZoom } = card({ selected: true });
    const main = screen.getByRole("button", { name: /Player 1/ });
    expect(main).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(main);
    expect(onSelect).toHaveBeenCalledTimes(1);
    await userEvent.dblClick(main);
    expect(onZoom).toHaveBeenCalledTimes(1);
  });

  it("eye button toggles hide without selecting the card", async () => {
    const hide = vi.fn();
    const { onSelect } = card({ onToggleHide: hide });
    await userEvent.click(screen.getByRole("button", { name: /hide|show/i }));
    expect(hide).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("takes the suggestion once, however often it is clicked", async () => {
    const take = vi.fn();
    const { onSelect } = card({ opinion: "2 points differ", onTake: take });
    await userEvent.dblClick(screen.getByRole("button", { name: "Take the suggestion for Player 1" }));
    expect(take).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("keeps the line for the opinion free, unless nobody is asked", () => {
    card({ opinion: "" });
    expect(document.querySelector(".opinion")).toBeInTheDocument();
    document.body.innerHTML = "";
    card();
    expect(document.querySelector(".opinion")).toBeNull();
  });
});
