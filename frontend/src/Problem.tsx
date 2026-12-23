/** A failure in words, with a button to try again where that makes sense. */
export function Problem({ text, onRetry, retry = "Retry" }: {
  text: string; onRetry?: () => void; retry?: string;
}) {
  return (
    <p className="msg" role="alert">
      <span>{text}</span>
      {onRetry && <button className="btn small" onClick={onRetry}>{retry}</button>}
    </p>
  );
}
