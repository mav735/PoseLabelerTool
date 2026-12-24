import { useFetched } from "./fetched";

export type Picture =
  | { status: "loading" | "failed"; img: null }
  | { status: "ready"; img: HTMLImageElement };

/** The picture before this one (for Undo), this one and the next. Each takes
    several megabytes, so no more than that. */
const KEPT = 3;

function load(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(url));
    img.src = url;
  });
}

/** Loads `url`; a late picture for another one is never returned. `ahead` loads
    the one that is likely to come next. Null: no picture is needed. */
export function useImage(url: string | null): { picture: Picture; retry: () => void; ahead: (url: string) => void } {
  const { answer, retry, ahead } = useFetched(url, () => load(url!), KEPT);
  return {
    picture: answer.status === "ready" ? { status: "ready", img: answer.value } : { status: answer.status, img: null },
    retry,
    ahead: (next) => ahead(next, () => load(next)),
  };
}
