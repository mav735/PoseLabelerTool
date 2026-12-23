import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Trash } from "./Trash";
import * as api from "./api";
import { ApiError } from "./api";

const many = Array.from({ length: 50 }, (_, i) => `img${i}`);
const pictures = () => document.querySelectorAll(".trash img").length;

describe("Trash", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(api, "trashList").mockResolvedValue({ stems: many });
    vi.spyOn(api, "trashRestore").mockResolvedValue({ ok: true });
  });

  it("loads one page of pictures at a time", async () => {
    render(<Trash dataset="ds" />);
    expect(await screen.findByText("1–24 of 50 images")).toBeInTheDocument();
    expect(pictures()).toBe(24);
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText("49–50 of 50 images")).toBeInTheDocument();
    expect(pictures()).toBe(2);
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
  });

  it("restores an image", async () => {
    render(<Trash dataset="ds" />);
    await userEvent.click(await screen.findByRole("button", { name: "Restore img3" }));
    expect(api.trashRestore).toHaveBeenCalledWith("ds", "img3");
    expect(await screen.findByText("img3 is back in the dataset.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Restore img3" })).toBeNull();
    expect(screen.getByText("1–24 of 49 images")).toBeInTheDocument();
  });

  it("steps back when the last page empties", async () => {
    vi.mocked(api.trashList).mockResolvedValue({ stems: many.slice(0, 25) });
    render(<Trash dataset="ds" />);
    await userEvent.click(await screen.findByRole("button", { name: "Next" }));
    await userEvent.click(screen.getByRole("button", { name: "Restore img24" }));
    expect(await screen.findByRole("button", { name: "Restore img0" })).toBeInTheDocument();
  });

  it.each([[() => Promise.reject(new ApiError("/x", 409, "a label with that name exists")),
    "Could not restore img0: a label with that name exists"],
    [() => Promise.resolve({ ok: false }), "Could not restore img0."]])(
    "keeps the image and says so when it cannot be restored", async (answer, text) => {
      vi.mocked(api.trashRestore).mockImplementation(answer);
      render(<Trash dataset="ds" />);
      await userEvent.click(await screen.findByRole("button", { name: "Restore img0" }));
      expect(await screen.findByText(text)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Restore img0" })).toBeEnabled();
    });

  it("tells an empty trash from one that could not be loaded", async () => {
    vi.mocked(api.trashList).mockRejectedValueOnce(new ApiError("/x", 500, "")).mockResolvedValue({ stems: [] });
    render(<Trash dataset="ds" />);
    expect(await screen.findByText(/could not load the trash/i)).toBeInTheDocument();
    expect(screen.queryByText("The trash is empty.")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("The trash is empty.")).toBeInTheDocument();
  });
});
