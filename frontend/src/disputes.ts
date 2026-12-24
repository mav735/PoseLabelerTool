import { FLIP_IDX, KPT_FULL_NAMES } from "./constants";
import type { Box, EInstance } from "./editor";
import { plural } from "./format";
import type { Apart } from "./render";
import { FAR, FEW } from "./suggest";
import type { CheckAnswer, CheckInfo } from "./types";

/** One person the two answers do not agree about. */
export interface Difference {
  /** Their places in the two answers; null in the one that does not have them. */
  first: number | null;
  second: number | null;
  /** The points that differ. None when only one answer has the person. */
  points: number[];
}

/** Whether an answer says anything about the labels: a dropped image or a question does not. */
export const hasLabels = ({ action }: CheckAnswer) => action !== "drop" && action !== "unsure";

/** In the order of the first answer; then those that only the second one has. */
export function differences({ second, result }: CheckInfo): Difference[] {
  if (!hasLabels(second)) return [];
  const known = new Map<number, Difference>(result.missing.map((first) => [first, { first, second: null, points: [] }]));
  for (const p of result.points) {
    const one = known.get(p.first) ?? { first: p.first, second: p.second, points: [] };
    one.points.push(p.k);
    known.set(p.first, one);
  }
  return [
    ...[...known.values()].sort((a, b) => a.first! - b.first!),
    ...result.extra.map((second) => ({ first: null, second, points: [] })),
  ];
}

/** As one of the two answers sees it. */
export function seenBy(side: "first" | "second", all: Difference[]): Apart[] {
  return all.map(({ first, second, points }) =>
    side === "first" ? { own: first, other: second, points } : { own: second, other: first, points });
}

/** Around these people as both answers have them; null when there is nobody. */
export function around(some: Difference[], first: EInstance[], second: EInstance[]): Box | null {
  const boxes = some.flatMap((d) => [first[d.first ?? -1]?.box, second[d.second ?? -1]?.box]).filter((b) => b != null);
  if (boxes.length === 0) return null;
  return [
    Math.min(...boxes.map((b) => b[0])), Math.min(...boxes.map((b) => b[1])),
    Math.max(...boxes.map((b) => b[2])), Math.max(...boxes.map((b) => b[3])),
  ];
}

// ── In words ──────────────────────────────────────────────────────────────

/** A long name must not push the rest of the sentence away. */
export const short = (name: string) => name.length > 20 ? `${name.slice(0, 19)}…` : name;

export const personName = (d: Difference) => d.first === null ? "One more person" : `Player ${d.first + 1}`;

function list(points: number[]): string {
  const names = points.map((k) => KPT_FULL_NAMES[k].toLowerCase());
  const last = names.pop();
  return `the ${names.length ? `${names.join(", ")} and ${last}` : last}`;
}

/** The same places with left and right exchanged: an easy slip, and a hard one to see. */
function swapped(d: Difference, { first, second, width, height }: CheckInfo): boolean {
  const a = first.instances[d.first ?? -1], b = second.instances[d.second ?? -1];
  if (!a || !b || d.points.length < 2) return false;
  const far = FAR * Math.max(a.w * width, a.h * height);
  return d.points.every((k) => {
    const [x, y, v] = a.kpts[k], [x2, y2, v2] = b.kpts[FLIP_IDX[k]];
    return v > 0 && v2 > 0 && Math.hypot((x - x2) * width, (y - y2) * height) <= far;
  });
}

/** What is different about this person. */
export function describe(d: Difference, check: CheckInfo): string {
  const { first, second } = check, a = short(first.user), b = short(second.user);
  if (d.second === null) return `only ${a} has this person`;
  if (d.first === null) return `only ${b} has this person`;
  if (swapped(d, check)) return `left and right are swapped, ${d.points.length} points differ`;
  if (d.points.length > FEW) return `a different pose, ${d.points.length} points differ`;
  const has = (answer: CheckAnswer, at: number, k: number) => (answer.instances[at]?.kpts[k]?.[2] ?? 0) > 0;
  const inFirst = d.points.filter((k) => has(first, d.first!, k)), inSecond = d.points.filter((k) => has(second, d.second!, k));
  const both = inFirst.filter((k) => inSecond.includes(k));
  const onlyFirst = inFirst.filter((k) => !both.includes(k)), onlySecond = inSecond.filter((k) => !both.includes(k));
  return [
    both.length > 0 && `${list(both)} ${both.length === 1 ? "is in another place" : "are in other places"}`,
    onlyFirst.length > 0 && `only ${a} has ${list(onlyFirst)}`,
    onlySecond.length > 0 && `only ${b} has ${list(onlySecond)}`,
  ].filter(Boolean).join("; ");
}

const capital = (text: string) => text[0].toUpperCase() + text.slice(1);
const people = ({ instances }: CheckAnswer) => instances.length ? plural(instances.length, "person", "people") : "nobody";

/** The whole difference in one sentence. */
export function headline(check: CheckInfo, all: Difference[]): string {
  const { first, second } = check, a = short(first.user), b = short(second.user);
  if (second.action === "drop") return `${b} would drop this image.`;
  if (second.action === "unsure") return second.comment ? `${b} was not sure: ${second.comment}` : `${b} was not sure about this image.`;
  if (!first.instances.length !== !second.instances.length) return `${a} labelled ${people(first)}, ${b} ${people(second)}.`;
  // The labels were changed since, by something that is not a decision here.
  if (all.length === 0) return "The two answers do not differ any more.";
  if (all.length > 1) return `${all.length} people differ.`;
  if (all[0].second === null) return `Only ${a} has player ${all[0].first! + 1}.`;
  if (all[0].first === null) return `Only ${b} has one more person.`;
  const what = describe(all[0], check);
  // With one person on the picture there is no doubt who it is about.
  return `${first.instances.length + second.instances.length > 2 ? `${personName(all[0])}: ${what}` : capital(what)}.`;
}
