export type InlineSensitivePart =
  | { kind: "text"; text: string }
  | { kind: "sensitive"; value: string; label?: string };

const INLINE_SENSITIVE_RE =
  /<(?:orgops-sensitive|sensitive)(?:\s+label=["']([^"']+)["'])?\s*>([\s\S]*?)<\/(?:orgops-sensitive|sensitive)>|\|\|([^|\n]+?)\|\|/gi;

const AUTO_SECRET_TOKEN_RE =
  /\b(org_sk_[A-Za-z0-9_-]{16,}|sk-(?:proj-|live-|test-|ant-|or-v1-|svcacct-)?[A-Za-z0-9_-]{20,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|xapp-\d+-[A-Za-z0-9-]+|AIza[0-9A-Za-z_-]{30,}|A(?:KIA|SIA)[0-9A-Z]{16}|eo_[A-Za-z0-9_-]{20,}|tvly-[A-Za-z0-9_-]{16,}|re_[A-Za-z0-9_]{20,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g;

const BEARER_TOKEN_RE = /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{20,})/gi;

const SECRET_ASSIGNMENT_RE =
  /\b([A-Za-z][A-Za-z0-9_.-]{0,60}?(?:api[_-]?key|secret[_-]?key|access[_-]?key|secret[_-]?access[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|private[_-]?key|signing[_-]?secret|webhook[_-]?secret|client[_-]?secret|bot[_-]?token|password|passwd|token|secret))(\s*[:=]\s*["'`]?)([^\s"'`,;{}[\]()<>]{8,})(["'`]?)/gi;

const PLACEHOLDER_VALUE_RE =
  /^(?:\*+|•+|\.{3,}|<[^>]+>|\$\{?[\w.-]+\}?|redacted|changeme|placeholder|example|your[_-].*|replace[_-].*|insert[_-].*|dummy|test|none|null|undefined|true|false|https?:\/\/.*)$/i;

type AutoMatch = {
  start: number;
  end: number;
  value: string;
  label: string;
};

function isLikelySecretValue(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 8) return false;
  if (PLACEHOLDER_VALUE_RE.test(trimmed)) return false;
  // Reject plain lowercase words/phrases without digits, uppercase, or symbol entropy
  // unless they look like a long opaque secret.
  if (/^[a-z]+$/.test(trimmed) && trimmed.length < 20) return false;
  return true;
}

function collectAutoSecretMatches(text: string): AutoMatch[] {
  const candidates: AutoMatch[] = [];

  for (const match of text.matchAll(AUTO_SECRET_TOKEN_RE)) {
    const token = match[1] ?? match[0] ?? "";
    const start = match.index ?? 0;
    if (!token) continue;
    candidates.push({
      start,
      end: start + token.length,
      value: token,
      label: "Secret",
    });
  }

  for (const match of text.matchAll(BEARER_TOKEN_RE)) {
    const prefix = match[1] ?? "";
    const token = match[2] ?? "";
    const start = (match.index ?? 0) + prefix.length;
    if (!token || !isLikelySecretValue(token)) continue;
    candidates.push({
      start,
      end: start + token.length,
      value: token,
      label: "Bearer token",
    });
  }

  for (const match of text.matchAll(SECRET_ASSIGNMENT_RE)) {
    const keyName = match[1] ?? "";
    const separator = match[2] ?? "";
    const value = match[3] ?? "";
    if (!keyName || !value || !isLikelySecretValue(value)) continue;
    const start = (match.index ?? 0) + keyName.length + separator.length;
    candidates.push({
      start,
      end: start + value.length,
      value,
      label: keyName,
    });
  }

  // Sort by start offset ascending, preferring longer matches at the same start.
  candidates.sort((left, right) =>
    left.start !== right.start ? left.start - right.start : right.end - left.end,
  );

  // Resolve overlaps greedily so every non-overlapping secret is hidden.
  const resolved: AutoMatch[] = [];
  let cursor = 0;
  for (const candidate of candidates) {
    if (candidate.start < cursor) continue;
    resolved.push(candidate);
    cursor = candidate.end;
  }
  return resolved;
}

function splitAutoSecrets(text: string): InlineSensitivePart[] {
  const matches = collectAutoSecretMatches(text);
  if (matches.length === 0) return [{ kind: "text", text }];

  const parts: InlineSensitivePart[] = [];
  let lastIndex = 0;
  for (const match of matches) {
    if (match.start > lastIndex) {
      parts.push({ kind: "text", text: text.slice(lastIndex, match.start) });
    }
    parts.push({ kind: "sensitive", value: match.value, label: match.label });
    lastIndex = match.end;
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

export type SensitivePlaceholderItem = {
  token: string;
  value: string;
  label?: string;
};

export function replaceInlineSensitiveWithPlaceholders(text: string): {
  text: string;
  items: Map<string, SensitivePlaceholderItem>;
} {
  const parts = splitInlineSensitiveText(text);
  const items = new Map<string, SensitivePlaceholderItem>();
  let out = "";
  let index = 0;
  for (const part of parts) {
    if (part.kind === "text") {
      out += part.text;
    } else {
      const token = `ORGOPSSENSITIVE${index++}END`;
      items.set(token, {
        token,
        value: part.value,
        ...(part.label ? { label: part.label } : {}),
      });
      out += token;
    }
  }
  return { text: out, items };
}

export const SENSITIVE_PLACEHOLDER_SPLIT_RE = /(ORGOPSSENSITIVE\d+END)/g;
