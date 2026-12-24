import { beforeEach, describe, it, expect, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import * as api from "./api";
import { ModelPicker } from "./ModelPicker";

const models = (...paths: string[]) => vi.spyOn(api, "listModels").mockResolvedValue(paths.map((path) => ({ name: path, path })));
async function open(model: string | null) {
  const onModel = vi.fn();
  render(<ModelPicker model={model} onModel={onModel} none="Suggestions off" label="Model" />);
  await act(async () => {});
  return onModel;
}
const picker = () => screen.getByRole<HTMLSelectElement>("combobox", { name: "Model" });
const options = () => [...picker().options].map((o) => o.textContent);
beforeEach(() => vi.restoreAllMocks());

describe("ModelPicker", () => {
  it("chooses the only model by itself, but not against a deliberate none", async () => {
    models("a.pt");
    expect(await open(null)).toHaveBeenCalledWith("a.pt");
    document.body.innerHTML = "";
    expect(await open("")).not.toHaveBeenCalled();
  });

  it("leaves the choice between several to the user", async () => {
    models("a.pt", "b.pt");
    const onModel = await open(null);
    expect(onModel).not.toHaveBeenCalled();
    expect(options()).toEqual(["Suggestions off", "a.pt", "b.pt"]);
    picker().focus();
    fireEvent.pointerDown(picker());
    fireEvent.change(picker(), { target: { value: "b.pt" } });
    expect(onModel).toHaveBeenCalledWith("b.pt");
    expect(picker()).not.toHaveFocus();
  });

  it("can be walked through with the keyboard", async () => {
    models("a.pt", "b.pt");
    const onModel = await open("");
    fireEvent.pointerDown(picker());                    // opened with the mouse once before
    picker().focus();
    for (const value of ["a.pt", "b.pt"]) {
      fireEvent.keyDown(picker(), { key: "ArrowDown" });
      fireEvent.change(picker(), { target: { value } });
      expect(picker()).toHaveFocus();
    }
    expect(onModel.mock.calls).toEqual([["a.pt"], ["b.pt"]]);
  });

  it("keeps a chosen model that is gone, and says so", async () => {
    models("a.pt");
    await open("old.pt");
    expect(options()).toEqual(["Suggestions off", "old.pt (not on the server)", "a.pt"]);
  });

  it.each(["Escape", "Enter"])("gives the keys back with %s", async (key) => {
    models("a.pt");
    await open("a.pt");
    picker().focus();
    fireEvent.keyDown(picker(), { key });
    expect(picker()).not.toHaveFocus();
  });
});
