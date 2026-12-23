import { useEffect, useState } from "react";

export type Picture =
  | { status: "loading" | "failed"; img: null }
  | { status: "ready"; img: HTMLImageElement };

const LOADING: Picture = { status: "loading", img: null };

/** Loads `url`. The answer always belongs to the `url` of this very render: a
    late picture for another one is never returned. */
export function useImage(url: string): { picture: Picture; retry: () => void } {
  const [state, setState] = useState<{ url: string; picture: Picture }>({ url, picture: LOADING });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    const done = (picture: Picture) => { if (alive) setState({ url, picture }); };
    const img = new Image();
    done(LOADING);
    img.onload = () => done({ status: "ready", img });
    img.onerror = () => done({ status: "failed", img: null });
    img.src = url;
    return () => { alive = false; };
  }, [url, attempt]);
  return {
    picture: state.url === url ? state.picture : LOADING,
    retry: () => setAttempt((n) => n + 1),
  };
}
