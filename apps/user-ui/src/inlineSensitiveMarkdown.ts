export type InlineSensitivePart =
  | { kind: "text"; text: string }
  | { kind: "sensitive"; value: string; label?: string };

const INLINE_SENSITIVE_RE =
  /<(?:orgops-sensitive|sensitive)(?:\s+label=["']([^"']+)["'])?\s*>([\s\S]*?)<\/(?:orgops-sensitive|sensitive)>|\|\|([^|\n]+?)\|\|/gi;

const AUTO_SECRET_TOKEN_RE =
  /\b(org_sk_[A-Za-z0-9_-]{16,}|sk-(?:proj-|live-|test-|ant-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16})\b/g;

function splitAutoSecrets(text: string): InlineSensitivePart[] {
  const parts: InlineSensitivePart[] = [];
  let lastIndex = 0;
  for (const match of text.matchAll(AUTO_SECRET_TOKEN_RE)) {
    const token = match[1] ?? match[0] ?? "";
    const start = match.index ?? 0;
    if (!token) continue;
    if (start > lastIndex) {
      parts.push({ kind: "text", text: text.slice(lastIndex, start) });
    }
    parts.push({ kind: "sensitive", value: token, label: "Secret" });
    lastIndex = start + token.length;
  }
  if (lastIndex < text.length) {
    parts.push({ kind: "text", text: text.slice(lastIndex) });
  }
  return parts.length > 0 ? parts : [{ kind: "text", text }];
}

export function splitInlineSensitiveText(text: string): InlineSensitivePart[] {
  if (!text) return [];
  const parts: InlineSensitivePart[] = [];
  let lastIndex = 0;

  for (const match of text.matchAll(INLINE_SENSITIVE_RE)) {
    const fullMatch = match[0] ?? "";
    const start = match.index ?? 0;
    const tagLabel = match[1]?.trim() || undefined;
    const value = (match[2] ?? match[3] ?? "").trim();
    if (!value) continue;

    if (start > lastIndex) {
      parts.push(...splitAutoSecrets(text.slice(lastIndex, start)));
    }
    parts.push({ kind: "sensitive", value, ...(tagLabel ? { label: tagLabel } : {}) });
    lastIndex = start + fullMatch.length;
  }

  if (lastIndex < text.length) {
    parts.push(...splitAutoSecrets(text.slice(lastIndex)));
  }

  return parts.length > 0 ? parts : [{ kind: "text", text }];
}

export function hasInlineSensitiveData(text: string): boolean {
  return splitInlineSensitiveText(text).some((part) => part.kind === "sensitive");
}
