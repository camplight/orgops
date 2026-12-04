import { useState } from "react";

type InlineSensitiveSpanProps = {
  value: string;
  label?: string;
};

export function InlineSensitiveSpan({ value, label }: InlineSensitiveSpanProps) {
  const [revealed, setRevealed] = useState(false);
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable.
    }
  };

  return (
    <span className={`inline-sensitive-chip${revealed ? " is-revealed" : ""}`}>
      {label ? <span className="inline-sensitive-label">{label}</span> : null}
      <code className="inline-sensitive-value">
        {revealed ? value : "••••••••••••"}
      </code>
      <button
        type="button"
        className="inline-sensitive-btn"
        aria-label={revealed ? "Hide sensitive value" : "Reveal sensitive value"}
        onClick={() => setRevealed((current) => !current)}
      >
        {revealed ? "Hide" : "Reveal"}
      </button>
      <button
        type="button"
        className="inline-sensitive-btn"
        aria-label="Copy sensitive value"
        onClick={() => void handleCopy()}
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </span>
  );
}
