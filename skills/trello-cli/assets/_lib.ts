import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const TRELLO_API_BASE = "https://api.trello.com/1";
export const TRELLO_CLI_RUNTIME = "orgops-direct-rest-v1";

export function isMainModule(
  metaUrl: string,
  argv1: string | undefined = process.argv[1],
): boolean {
  if (typeof argv1 !== "string" || !argv1.trim()) return false;
  const resolveReal = (filePath: string) => {
    try {
      return fs.realpathSync(filePath);
    } catch {
      return path.resolve(filePath);
    }
  };
  return resolveReal(fileURLToPath(metaUrl)) === resolveReal(argv1);
}

export type TrelloCredentials = {
  apiKey: string;
  token: string;
};

export type TrelloCustomFieldOption = {
  id: string;
  idCustomField?: string;
  value?: { text?: string };
  color?: string;
};

export type TrelloCustomFieldDefinition = {
  id: string;
  name: string;
  type: "number" | "text" | "checkbox" | "date" | "list" | string;
  options?: TrelloCustomFieldOption[];
};

export type TrelloCustomFieldItem = {
  id: string;
  idCustomField: string;
  idValue?: string | null;
  value?: {
    number?: string;
    text?: string;
    checked?: string;
    date?: string;
  } | null;
};

export type ResolvedCustomField = {
  fieldId: string;
  name: string;
  type: string;
  value: string | number | boolean | null;
  optionId?: string;
};

export type TrelloListSummary = {
  id: string;
  name: string;
  closed?: boolean;
  pos?: number;
};

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export function getTrelloCredentials(
  env: Record<string, string | undefined> = process.env,
): TrelloCredentials {
  const apiKey = (env.TRELLO_API_KEY || "").trim();
  const token = (env.TRELLO_TOKEN || "").trim();

  if (!apiKey || !token) {
    const missing = [
      !apiKey && "TRELLO_API_KEY",
      !token && "TRELLO_TOKEN",
    ]
      .filter(Boolean)
      .join(" and ");
    throw new Error(
      `Missing ${missing} in environment. Store TRELLO_API_KEY and TRELLO_TOKEN as private secrets for this agent.`,
    );
  }

  return { apiKey, token };
}

export function redactTrelloSecrets(
  text: string,
  creds?: Partial<TrelloCredentials>,
): string {
  let out = text;
  if (creds?.apiKey) {
    out = out.split(creds.apiKey).join("[REDACTED_TRELLO_KEY]");
    out = out.split(encodeURIComponent(creds.apiKey)).join("[REDACTED_TRELLO_KEY]");
  }
  if (creds?.token) {
    out = out.split(creds.token).join("[REDACTED_TRELLO_TOKEN]");
    out = out.split(encodeURIComponent(creds.token)).join("[REDACTED_TRELLO_TOKEN]");
  }
  return out
    .replace(/([?&]key=)[^&\s]+/gi, "$1[REDACTED]")
    .replace(/([?&]token=)[^&\s]+/gi, "$1[REDACTED]");
}

export function extractTrelloId(input: string, kind?: "board" | "card"): string {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error(`Missing Trello ${kind ?? "entity"} ID or URL.`);
  }

  if (!kind || kind === "board") {
    const boardMatch = trimmed.match(/trello\.com\/b\/([a-zA-Z0-9]+)/i);
    if (boardMatch?.[1]) return boardMatch[1];
  }
  if (!kind || kind === "card") {
    const cardMatch = trimmed.match(/trello\.com\/c\/([a-zA-Z0-9]+)/i);
    if (cardMatch?.[1]) return cardMatch[1];
  }

  if (/^https?:\/\//i.test(trimmed)) {
    throw new Error(`Could not extract Trello ${kind ?? "entity"} ID from URL: ${trimmed}`);
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(trimmed)) {
    throw new Error(`Invalid Trello ${kind ?? "entity"} ID: ${trimmed}`);
  }
  return trimmed;
}

export function normalizeTrelloApiPath(apiPath: string): string {
  const trimmed = apiPath.trim();
  if (!trimmed) {
    throw new Error("Trello API path cannot be empty.");
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || trimmed.startsWith("//")) {
    throw new Error(
      'Trello API path must be a relative path starting with "/", not a full URL.',
    );
  }
  const withSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withSlash.startsWith("/1/") ? withSlash.slice(2) : withSlash;
}

export function buildTrelloUrl(
  apiPath: string,
  creds: TrelloCredentials,
  query?: Record<string, string | number | boolean | undefined | null>,
): string {
  const normalizedPath = normalizeTrelloApiPath(apiPath);
  const url = new URL(`${TRELLO_API_BASE}${normalizedPath}`);
  if (url.origin !== "https://api.trello.com" || !url.pathname.startsWith("/1/")) {
    throw new Error(
      `Refusing to send Trello credentials to unexpected URL: ${url.origin}${url.pathname}`,
    );
  }
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null || v === "") continue;
      if (k === "key" || k === "token") continue;
      url.searchParams.set(k, String(v));
    }
  }
  url.searchParams.set("key", creds.apiKey);
  url.searchParams.set("token", creds.token);
  return url.toString();
}

export type TrelloRequestOptions = {
  method?: string;
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  env?: Record<string, string | undefined>;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
};

export async function trelloRequest<T = unknown>(
  apiPath: string,
  options: TrelloRequestOptions = {},
): Promise<T> {
  const env = options.env ?? process.env;
  const creds = getTrelloCredentials(env);
  const fetchImpl = options.fetchImpl ?? fetch;
  const method = (options.method || "GET").toUpperCase();
  const url = buildTrelloUrl(apiPath, creds, options.query);

  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  let bodyStr: string | undefined;
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    bodyStr = JSON.stringify(options.body);
  }

  let res: Response;
  try {
    res = await fetchImpl(url, {
      method,
      headers,
      body: bodyStr,
      signal: AbortSignal.timeout(options.timeoutMs ?? 25_000),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Trello API request failed (${method} ${apiPath}): ${redactTrelloSecrets(msg, creds)}`,
    );
  }

  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // Trello returns plain text for some error responses.
  }

  if (!res.ok) {
    const rawDetail =
      parsed && typeof parsed === "object" && "message" in parsed
        ? String((parsed as { message: unknown }).message)
        : text.slice(0, 400);
    const detail = redactTrelloSecrets(rawDetail || res.statusText, creds);
    if (res.status === 401) {
      throw new Error(
        `Trello authentication failed (401): ${detail}. Check TRELLO_API_KEY and TRELLO_TOKEN.`,
      );
    }
    if (res.status === 404) {
      throw new Error(`Trello resource not found or inaccessible (404): ${detail}`);
    }
    if (res.status === 429) {
      throw new Error(`Trello rate limit exceeded (429): ${detail}. Retry shortly.`);
    }
    throw new Error(`Trello API error (${res.status}): ${detail}`);
  }

  return parsed as T;
}

export function resolveListFromArray(
  lists: TrelloListSummary[],
  listIdOrName: string,
): TrelloListSummary {
  const target = listIdOrName.trim();
  if (!target) throw new Error("List ID or name is required.");

  const byId = lists.find((l) => l.id === target);
  if (byId) return byId;

  const lower = target.toLowerCase();
  const byExactName = lists.find((l) => l.name.trim().toLowerCase() === lower);
  if (byExactName) return byExactName;

  const openNames = lists
    .filter((l) => !l.closed)
    .map((l) => `"${l.name}"`)
    .join(", ");
  throw new Error(
    `Trello list "${target}" not found on board. Available open lists: ${openNames || "(none)"}`,
  );
}

export function formatCustomFieldValues(
  items: TrelloCustomFieldItem[] | undefined,
  definitions: TrelloCustomFieldDefinition[] | undefined,
): ResolvedCustomField[] {
  if (!items || items.length === 0) return [];
  const defById = new Map<string, TrelloCustomFieldDefinition>();
  for (const def of definitions ?? []) {
    defById.set(def.id, def);
  }

  return items.map((item) => {
    const def = defById.get(item.idCustomField);
    const name = def?.name ?? item.idCustomField;
    const type = def?.type ?? "unknown";

    if (type === "list" || item.idValue) {
      const opt = def?.options?.find((o) => o.id === item.idValue);
      return {
        fieldId: item.idCustomField,
        name,
        type,
        value: opt?.value?.text ?? item.idValue ?? null,
        ...(item.idValue ? { optionId: item.idValue } : {}),
      };
    }

    if (item.value?.number !== undefined) {
      const num = Number(item.value.number);
      return {
        fieldId: item.idCustomField,
        name,
        type,
        value: Number.isFinite(num) ? num : item.value.number,
      };
    }
    if (item.value?.checked !== undefined) {
      return {
        fieldId: item.idCustomField,
        name,
        type,
        value: item.value.checked === "true",
      };
    }
    if (item.value?.date !== undefined) {
      return {
        fieldId: item.idCustomField,
        name,
        type,
        value: item.value.date,
      };
    }
    if (item.value?.text !== undefined) {
      return {
        fieldId: item.idCustomField,
        name,
        type,
        value: item.value.text,
      };
    }

    return {
      fieldId: item.idCustomField,
      name,
      type,
      value: null,
    };
  });
}

export function resolveCustomFieldDefinition(
  definitions: TrelloCustomFieldDefinition[],
  fieldIdOrName: string,
): TrelloCustomFieldDefinition {
  const target = fieldIdOrName.trim();
  if (!target) throw new Error("Custom field ID or name is required.");

  const byId = definitions.find((d) => d.id === target);
  if (byId) return byId;

  const lower = target.toLowerCase();
  const byName = definitions.find((d) => d.name.trim().toLowerCase() === lower);
  if (byName) return byName;

  const available = definitions.map((d) => `"${d.name}" (${d.type})`).join(", ");
  throw new Error(
    `Custom field "${target}" not found on board. Available custom fields: ${available || "(none)"}`,
  );
}

export function buildCustomFieldPayload(
  def: TrelloCustomFieldDefinition,
  rawValue: string | undefined,
  clear = false,
): Record<string, unknown> {
  if (clear) {
    return def.type === "list" ? { idValue: "" } : { value: "" };
  }
  if (rawValue === undefined) {
    throw new Error(`Provide --value <val> or --clear for custom field "${def.name}".`);
  }
  const val = rawValue.trim();

  switch (def.type) {
    case "number": {
      const normalized = val.replace(/,/g, "");
      if (!normalized || !Number.isFinite(Number(normalized))) {
        throw new Error(
          `Custom field "${def.name}" expects a numeric value, got "${rawValue}".`,
        );
      }
      return { value: { number: String(Number(normalized)) } };
    }
    case "text":
      return { value: { text: rawValue } };
    case "checkbox": {
      const lower = val.toLowerCase();
      if (!["true", "false", "1", "0", "yes", "no"].includes(lower)) {
        throw new Error(
          `Custom field "${def.name}" expects true/false, got "${rawValue}".`,
        );
      }
      const checked = ["true", "1", "yes"].includes(lower) ? "true" : "false";
      return { value: { checked } };
    }
    case "date": {
      const parsed = Date.parse(val);
      if (Number.isNaN(parsed)) {
        throw new Error(
          `Custom field "${def.name}" expects an ISO date string, got "${rawValue}".`,
        );
      }
      return { value: { date: new Date(parsed).toISOString() } };
    }
    case "list": {
      const options = def.options ?? [];
      const match =
        options.find((o) => o.id === val) ??
        options.find(
          (o) => (o.value?.text ?? "").trim().toLowerCase() === val.toLowerCase(),
        );
      if (!match) {
        const names = options.map((o) => `"${o.value?.text ?? o.id}"`).join(", ");
        throw new Error(
          `Invalid option "${rawValue}" for custom field "${def.name}". Allowed options: ${names || "(none)"}`,
        );
      }
      return { idValue: match.id };
    }
    default:
      throw new Error(
        `Unsupported Trello custom field type "${def.type}" on "${def.name}".`,
      );
  }
}

export type ParsedArgs = {
  positional: string[];
  flags: Record<string, string>;
  multiFlags: Record<string, string[]>;
};

const BOOLEAN_FLAGS = new Set([
  "custom-fields",
  "clear",
  "help",
  "version",
  "offline",
]);

export function parseFlags(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  const multiFlags: Record<string, string[]> = {};

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") continue;
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      let key: string;
      let value: string;
      if (eqIdx > 2) {
        key = arg.slice(2, eqIdx);
        value = arg.slice(eqIdx + 1);
      } else {
        key = arg.slice(2);
        const next = argv[i + 1];
        if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith("--")) {
          value = next;
          i += 1;
        } else {
          value = "true";
        }
      }
      flags[key] = value;
      if (!multiFlags[key]) multiFlags[key] = [];
      multiFlags[key]!.push(value);
    } else {
      positional.push(arg);
    }
  }

  return { positional, flags, multiFlags };
}
