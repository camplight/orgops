import { pathToFileURL } from "node:url";

import {
  TRELLO_CLI_RUNTIME,
  parseFlags,
  trelloRequest,
  type FetchLike,
} from "./_lib";

export type EnsureReport = {
  ok: boolean;
  runtime: string;
  hasApiKey: boolean;
  hasToken: boolean;
  authenticated: boolean;
  member?: {
    id: string;
    username: string;
    fullName: string;
    url?: string;
  };
  warning?: string;
};

export type EnsureOptions = {
  env?: Record<string, string | undefined>;
  fetchImpl?: FetchLike;
  offline?: boolean;
};

export async function buildEnsureReport(
  options: EnsureOptions = {},
): Promise<EnsureReport> {
  const env = options.env ?? process.env;
  const hasApiKey = Boolean((env.TRELLO_API_KEY || "").trim());
  const hasToken = Boolean((env.TRELLO_TOKEN || "").trim());

  if (!hasApiKey || !hasToken) {
    return {
      ok: false,
      runtime: TRELLO_CLI_RUNTIME,
      hasApiKey,
      hasToken,
      authenticated: false,
      warning:
        "TRELLO_API_KEY and TRELLO_TOKEN must both be set as private secrets for this agent.",
    };
  }

  if (options.offline) {
    return {
      ok: true,
      runtime: TRELLO_CLI_RUNTIME,
      hasApiKey,
      hasToken,
      authenticated: false,
    };
  }

  try {
    const member = await trelloRequest<{
      id: string;
      username: string;
      fullName: string;
      url?: string;
    }>("/members/me", {
      env,
      fetchImpl: options.fetchImpl,
      query: { fields: "id,username,fullName,url" },
    });
    return {
      ok: true,
      runtime: TRELLO_CLI_RUNTIME,
      hasApiKey,
      hasToken,
      authenticated: true,
      member,
    };
  } catch (err) {
    return {
      ok: false,
      runtime: TRELLO_CLI_RUNTIME,
      hasApiKey,
      hasToken,
      authenticated: false,
      warning: err instanceof Error ? err.message : String(err),
    };
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  pathToFileURL(process.argv[1]!).href === import.meta.url;

if (isMain) {
  const { flags } = parseFlags(process.argv.slice(2));
  buildEnsureReport({ offline: flags.offline === "true" })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      if (!report.ok) process.exit(1);
    })
    .catch((err) => {
      console.error(
        JSON.stringify(
          { ok: false, error: err instanceof Error ? err.message : String(err) },
          null,
          2,
        ),
      );
      process.exit(1);
    });
}
