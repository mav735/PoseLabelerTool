import { useRef } from "react";
import { ApiError, isLeased, lease, undo, type Leased } from "./api";
import type { Action, Queue } from "./types";

/** Takes back the user's latest action in a queue and returns that image. Without an answer it
    may have worked, and another undo would take back the action before. So this asks which image
    is open now, and until there is an answer to that, a further call only asks again. The result
    has no `undone` then. `screen`: what the user is looking at; a new one ends the doubt. */
export function useUndo(screen: unknown) {
  const doubt = useRef<{ screen: unknown; error: unknown } | null>(null);
  return async (dataset: string, queue: Queue, user_id: number, lease_id?: number): Promise<Leased & { undone?: Action }> => {
    if (doubt.current?.screen !== screen) {
      try {
        return await undo({ dataset, ...queue, user_id, lease_id });
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 0) throw error;
        doubt.current = { screen, error };
      }
    }
    const { error } = doubt.current!;
    const open = await lease(dataset, queue, user_id);
    doubt.current = null;
    if (!isLeased(open)) throw error;       // not even the image of the undo: it did not work
    return open;
  };
}
