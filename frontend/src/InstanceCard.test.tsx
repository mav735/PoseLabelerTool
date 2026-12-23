import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { InstanceCard } from "./InstanceCard";

const all2 = Array.from({ length: 15 }, () => 2);

describe("InstanceCard", () => {
  it("renders label, vis count, and 15 dots", () => {
    render(<InstanceCard label="Player 1" source="gt" vs={all2} />);
    expect(screen.getByText("Player 1")).toBeInTheDocument();
    expect(screen.getByText("15/15")).toBeInTheDocument();
    expect(document.querySelectorAll(".dot")).toHaveLength(15);
  });

  it("names every dot and its visibility", () => {
    render(<InstanceCard label="P" source="gt" vs={[2, 1, 0, ...all2.slice(3)]} />);
    expect(screen.getByTitle("Head: visible")).toBeInTheDocument();
    expect(screen.getByTitle("Chest: occluded")).toBeInTheDocument();
    expect(screen.getByTitle("Pelvis: absent")).toBeInTheDocument();
  });

  it("is a button that selects, and zooms on a double click", async () => {
    const onSelect = vi.fn(), onZoom = vi.fn();
    render(<InstanceCard label="P1" source="gt" vs={all2} selected onSelect={onSelect} onZoom={onZoom} />);
    const card = screen.getByRole("button", { name: /P1/ });
    expect(card).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(card);
    expect(onSelect).toHaveBeenCalledTimes(1);
    await userEvent.dblClick(card);
    expect(onZoom).toHaveBeenCalledTimes(1);
  });

  it("eye button toggles hide without selecting the card", async () => {
    const hide = vi.fn(), select = vi.fn();
    render(<InstanceCard label="P1" source="gt" vs={all2} onSelect={select} onToggleHide={hide} />);
    await userEvent.click(screen.getByRole("button", { name: /hide|show/i }));
    expect(hide).toHaveBeenCalledTimes(1);
    expect(select).not.toHaveBeenCalled();
  });

  it("renders no buttons when nothing can be done with it", () => {
    render(<InstanceCard label="P1" source="gt" vs={all2} />);
    expect(screen.queryByRole("button")).toBeNull();
  });
});
