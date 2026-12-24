import type { Action } from "./types";

export const NUM_KPTS = 15;
export const KPT_NAMES = ["hd","ch","pl","ls","rs","lh","rh","lw","rw","lf","rf","le","re","lk","rk"];
export const KPT_FULL_NAMES = [
  "Head", "Chest", "Pelvis", "Left shoulder", "Right shoulder", "Left hip", "Right hip", "Left wrist",
  "Right wrist", "Left foot", "Right foot", "Left elbow", "Right elbow", "Left knee", "Right knee",
];
export const SKELETON: [number, number][] = [
  [0,1],[1,2],[1,3],[1,4],[3,11],[11,7],[4,12],[12,8],[2,5],[2,6],[5,13],[13,9],[6,14],[14,10],
];
export const FLIP_IDX = [0,1,2,4,3,6,5,8,7,10,9,12,11,14,13];
export const GT_COLOR = "rgb(0,200,200)";
export const PRED_COLOR = "rgb(255,0,255)";

/** The person's own left and right, not the viewer's. */
export type Side = "left" | "right" | "mid";
export const KPT_SIDE: Side[] = KPT_NAMES.map((n) => n[0] === "l" ? "left" : n[0] === "r" ? "right" : "mid");
/** Blue and orange stay apart for colour-blind eyes, and both from PRED_COLOR. */
export const SIDE_COLORS: Record<Side, string> = {
  left: "rgb(77,171,255)", right: "rgb(255,159,51)", mid: "rgb(238,242,246)",
};
export const ABSENT_COLOR = "rgb(128,128,128)";
/** What was decided, for a decision that is made. */
export const DECISIONS: Record<Action, string> = {
  keep: "Kept", clear: "Cleared", edit: "Edited", replace: "Replaced", drop: "Dropped", unsure: "Not sure",
};
/** By the visibility value in the label file. */
export const VIS_NAMES = ["absent", "occluded", "visible"];
