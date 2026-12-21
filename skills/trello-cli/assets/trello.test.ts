import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { canCreateSymlinks } from "../../../test-support/symlinks";

import {
  buildCustomFieldPayload,
  buildTrelloUrl,
  extractTrelloId,
  formatCustomFieldValues,
  getTrelloCredentials,
  isMainModule,
  parseFlags,
  redactTrelloSecrets,
  resolveListFromArray,
  trelloRequest,
  type FetchLike,
  type TrelloCustomFieldDefinition,
} from "./_lib";
import { buildEnsureReport } from "./ensure";
import { runTrelloCli } from "./run";

const TEST_ENV = {
  TRELLO_API_KEY: "test_api_key_12345",
  TRELLO_TOKEN: "ATTA_secret_token_67890",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("trello-cli _lib helpers", () => {
  it("extracts board and card IDs from URLs, shortLinks, and raw IDs", () => {
    expect(
      extractTrelloId(
        "https://trello.com/b/3E2U78Gn/business-flow-subscriptionsexpenses",
        "board",
      ),
    ).toBe("3E2U78Gn");
    expect(
      extractTrelloId("https://trello.com/c/AbCd1234/42-cursor-team", "card"),
    ).toBe("AbCd1234");
    expect(extractTrelloId("3E2U78Gn", "board")).toBe("3E2U78Gn");
    expect(() => extractTrelloId("https://example.com/not-trello", "board")).toThrow(
      /Could not extract/,
    );
    expect(() => extractTrelloId("../evil", "card")).toThrow(/Invalid Trello/);
  });

  it("requires both TRELLO_API_KEY and TRELLO_TOKEN", () => {
    expect(getTrelloCredentials(TEST_ENV)).toEqual({
      apiKey: "test_api_key_12345",
      token: "ATTA_secret_token_67890",
    });
    expect(() => getTrelloCredentials({})).toThrow(/TRELLO_API_KEY and TRELLO_TOKEN/);
    expect(() =>
      getTrelloCredentials({ TRELLO_API_KEY: "only-key" }),
    ).toThrow(/TRELLO_TOKEN/);
  });

  it("enforces api.trello.com origin and rejects URL injection", () => {
    const creds = getTrelloCredentials(TEST_ENV);
    const url = buildTrelloUrl("/boards/3E2U78Gn/cards", creds, {
      fields: "name",
      key: "ignored",
      token: "ignored",
    });
    const parsed = new URL(url);
    expect(parsed.origin).toBe("https://api.trello.com");
    expect(parsed.pathname).toBe("/1/boards/3E2U78Gn/cards");
    expect(parsed.searchParams.get("fields")).toBe("name");
    expect(parsed.searchParams.get("key")).toBe(TEST_ENV.TRELLO_API_KEY);
    expect(parsed.searchParams.get("token")).toBe(TEST_ENV.TRELLO_TOKEN);

    expect(() => buildTrelloUrl("https://evil.example/steal", creds)).toThrow(
      /relative path/,
    );
    expect(() => buildTrelloUrl("//evil.example/steal", creds)).toThrow(
      /relative path/,
    );
    expect(() => buildTrelloUrl("/../outside", creds)).toThrow(
      /unexpected URL/,
    );
  });

  it("redacts API keys and tokens from error messages", async () => {
    const creds = getTrelloCredentials(TEST_ENV);
    expect(
      redactTrelloSecrets(
        `Failed GET https://api.trello.com/1/members/me?key=${creds.apiKey}&token=${creds.token}`,
        creds,
      ),
    ).not.toContain(creds.apiKey);

    const failingFetch: FetchLike = async (input) => {
      throw new Error(`network failure for ${String(input)}`);
    };
    const err = await trelloRequest("/members/me", {
      env: TEST_ENV,
      fetchImpl: failingFetch,
    }).catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain("[REDACTED]");
    expect(err.message).not.toContain(TEST_ENV.TRELLO_API_KEY);
    expect(err.message).not.toContain(TEST_ENV.TRELLO_TOKEN);
  });

  it("resolves lists by ID or case-insensitive name", () => {
    const lists = [
      { id: "list1", name: "active paid per month", closed: false },
      { id: "list2", name: "terminated", closed: false },
    ];
    expect(resolveListFromArray(lists, "list2").id).toBe("list2");
    expect(resolveListFromArray(lists, "Active Paid Per Month").id).toBe("list1");
    expect(() => resolveListFromArray(lists, "missing")).toThrow(
      /Available open lists: "active paid per month", "terminated"/,
    );
  });

  it("formats and builds payloads for all custom field types", () => {
    const defs: TrelloCustomFieldDefinition[] = [
      { id: "cf_num", name: "Total per month", type: "number" },
      {
        id: "cf_cur",
        name: "Currency",
        type: "list",
        options: [
          { id: "opt_eur", value: { text: "EUR" } },
          { id: "opt_usd", value: { text: "USD" } },
        ],
      },
      { id: "cf_chk", name: "Active", type: "checkbox" },
      { id: "cf_txt", name: "Notes", type: "text" },
    ];

    const resolved = formatCustomFieldValues(
      [
        { id: "i1", idCustomField: "cf_num", value: { number: "480.5" } },
        { id: "i2", idCustomField: "cf_cur", idValue: "opt_eur" },
        { id: "i3", idCustomField: "cf_chk", value: { checked: "true" } },
      ],
      defs,
    );
    expect(resolved).toEqual([
      { fieldId: "cf_num", name: "Total per month", type: "number", value: 480.5 },
      {
        fieldId: "cf_cur",
        name: "Currency",
        type: "list",
        value: "EUR",
        optionId: "opt_eur",
      },
      { fieldId: "cf_chk", name: "Active", type: "checkbox", value: true },
    ]);

    expect(buildCustomFieldPayload(defs[0]!, "1,250.50")).toEqual({
      value: { number: "1250.5" },
    });
    expect(buildCustomFieldPayload(defs[1]!, "eur")).toEqual({
      idValue: "opt_eur",
    });
    expect(buildCustomFieldPayload(defs[1]!, undefined, true)).toEqual({
      idValue: "",
    });
    expect(buildCustomFieldPayload(defs[0]!, undefined, true)).toEqual({
      value: "",
    });
    expect(buildCustomFieldPayload(defs[2]!, "yes")).toEqual({
      value: { checked: "true" },
    });
    expect(() => buildCustomFieldPayload(defs[1]!, "JPY")).toThrow(
      /Allowed options: "EUR", "USD"/,
    );
  });

  it("parses positional args, boolean flags, and repeatable --query flags", () => {
    const parsed = parseFlags([
      "--",
      "cards",
      "3E2U78Gn",
      "--list",
      "active paid per month",
      "--custom-fields",
      "--query",
      "a=1",
      "--query=b=2",
    ]);
    expect(parsed.positional).toEqual(["cards", "3E2U78Gn"]);
    expect(parsed.flags.list).toBe("active paid per month");
    expect(parsed.flags["custom-fields"]).toBe("true");
    expect(parsed.multiFlags.query).toEqual(["a=1", "b=2"]);
  });
});

describe("trello-cli ensure.ts", () => {
  it("reports missing credentials without making network calls", async () => {
    let called = false;
    const report = await buildEnsureReport({
      env: {},
      fetchImpl: async () => {
        called = true;
        return jsonResponse({});
      },
    });
    expect(called).toBe(false);
    expect(report.ok).toBe(false);
    expect(report.hasApiKey).toBe(false);
    expect(report.hasToken).toBe(false);
  });

  it("verifies live Trello auth against /members/me", async () => {
    const report = await buildEnsureReport({
      env: TEST_ENV,
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        expect(url.pathname).toBe("/1/members/me");
        return jsonResponse({
          id: "m1",
          username: "fairlightagent",
          fullName: "FairLight Agent",
          url: "https://trello.com/fairlightagent",
        });
      },
    });
    expect(report.ok).toBe(true);
    expect(report.authenticated).toBe(true);
    expect(report.member?.username).toBe("fairlightagent");
  });

  it("returns ok:false on 401 unauthorized without leaking secrets", async () => {
    const report = await buildEnsureReport({
      env: TEST_ENV,
      fetchImpl: async () => new Response("invalid token", { status: 401 }),
    });
    expect(report.ok).toBe(false);
    expect(report.authenticated).toBe(false);
    expect(report.warning).toContain("401");
    expect(report.warning).not.toContain(TEST_ENV.TRELLO_TOKEN);
  });
});

describe("trello-cli run.ts", () => {
  it("lists cards filtered by list name with resolved custom fields", async () => {
    const requests: string[] = [];
    const fetchImpl: FetchLike = async (input) => {
      const url = new URL(String(input));
      requests.push(url.pathname);
      if (url.pathname === "/1/boards/3E2U78Gn/lists") {
        return jsonResponse([
          { id: "list_m", name: "active paid per month", closed: false },
        ]);
      }
      if (url.pathname === "/1/boards/3E2U78Gn/customFields") {
        return jsonResponse([
          { id: "cf_total", name: "Total per month", type: "number" },
          {
            id: "cf_cur",
            name: "Currency",
            type: "list",
            options: [{ id: "opt_eur", value: { text: "EUR" } }],
          },
        ]);
      }
      if (url.pathname === "/1/lists/list_m/cards/open") {
        return jsonResponse([
          {
            id: "card1",
            shortLink: "c1",
            idBoard: "board_full_1",
            idList: "list_m",
            name: "Cursor Team",
            desc: "AI coding tool",
            url: "https://trello.com/c/c1/1-cursor-team",
            closed: false,
            labels: [{ id: "l1", name: "Engineering", color: "blue" }],
            customFieldItems: [
              { id: "cfi1", idCustomField: "cf_total", value: { number: "480" } },
              { id: "cfi2", idCustomField: "cf_cur", idValue: "opt_eur" },
            ],
          },
        ]);
      }
      throw new Error(`Unexpected path: ${url.pathname}`);
    };

    const result = await runTrelloCli(
      [
        "--",
        "cards",
        "https://trello.com/b/3E2U78Gn/business-flow-subscriptionsexpenses",
        "--list",
        "active paid per month",
        "--custom-fields",
      ],
      { env: TEST_ENV, fetchImpl },
    );

    expect(result.ok).toBe(true);
    expect(result.count).toBe(1);
    const cards = result.cards as Array<Record<string, unknown>>;
    expect(cards[0]?.name).toBe("Cursor Team");
    expect(cards[0]?.listName).toBe("active paid per month");
    expect(cards[0]?.customFields).toEqual([
      { fieldId: "cf_total", name: "Total per month", type: "number", value: 480 },
      {
        fieldId: "cf_cur",
        name: "Currency",
        type: "list",
        value: "EUR",
        optionId: "opt_eur",
      },
    ]);
    expect(requests).toContain("/1/lists/list_m/cards/open");
  });

  it("sets a dropdown custom field by human-readable option name", async () => {
    let putBody: unknown;
    const fetchImpl: FetchLike = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/1/cards/c1" && init?.method === "GET") {
        return jsonResponse({ id: "card1", idBoard: "board1", name: "Cursor Team" });
      }
      if (url.pathname === "/1/boards/board1/customFields") {
        return jsonResponse([
          {
            id: "cf_cur",
            name: "Currency",
            type: "list",
            options: [{ id: "opt_eur", value: { text: "EUR" } }],
          },
        ]);
      }
      if (
        url.pathname === "/1/cards/card1/customField/cf_cur/item" &&
        init?.method === "PUT"
      ) {
        putBody = JSON.parse(String(init.body));
        return jsonResponse({
          id: "item1",
          idCustomField: "cf_cur",
          idValue: "opt_eur",
        });
      }
      throw new Error(`Unexpected ${init?.method} ${url.pathname}`);
    };

    const result = await runTrelloCli(
      [
        "--",
        "set-custom-field",
        "https://trello.com/c/c1/cursor-team",
        "--field",
        "Currency",
        "--value",
        "EUR",
      ],
      { env: TEST_ENV, fetchImpl },
    );

    expect(putBody).toEqual({ idValue: "opt_eur" });
    expect(result.ok).toBe(true);
    expect(result.resolved).toEqual({
      fieldId: "cf_cur",
      name: "Currency",
      type: "list",
      value: "EUR",
      optionId: "opt_eur",
    });
  });

  it("creates and moves cards resolving list names on the target board", async () => {
    const calls: Array<{ method: string; path: string; params: Record<string, string> }> = [];
    const fetchImpl: FetchLike = async (input, init) => {
      const url = new URL(String(input));
      const params: Record<string, string> = {};
      for (const [k, v] of url.searchParams.entries()) {
        if (k !== "key" && k !== "token") params[k] = v;
      }
      calls.push({ method: init?.method || "GET", path: url.pathname, params });

      if (url.pathname === "/1/boards/3E2U78Gn/lists") {
        return jsonResponse([
          { id: "l_month", name: "active paid per month", closed: false },
          { id: "l_term", name: "terminated", closed: false },
        ]);
      }
      if (url.pathname === "/1/cards" && init?.method === "POST") {
        return jsonResponse({
          id: "card_new",
          shortLink: "cn1",
          idBoard: "3E2U78Gn",
          idList: "l_month",
          name: "New SaaS",
          url: "https://trello.com/c/cn1",
          closed: false,
        });
      }
      if (url.pathname === "/1/cards/card_new" && init?.method === "GET") {
        return jsonResponse({ id: "card_new", idBoard: "3E2U78Gn" });
      }
      if (url.pathname === "/1/cards/card_new" && init?.method === "PUT") {
        return jsonResponse({
          id: "card_new",
          shortLink: "cn1",
          idBoard: "3E2U78Gn",
          idList: "l_term",
          name: "New SaaS",
          url: "https://trello.com/c/cn1",
          closed: false,
        });
      }
      throw new Error(`Unexpected ${init?.method} ${url.pathname}`);
    };

    const created = await runTrelloCli(
      [
        "create-card",
        "--board",
        "3E2U78Gn",
        "--list",
        "active paid per month",
        "--name",
        "New SaaS",
      ],
      { env: TEST_ENV, fetchImpl },
    );
    expect(created.ok).toBe(true);

    const moved = await runTrelloCli(
      ["move-card", "card_new", "--list", "terminated"],
      { env: TEST_ENV, fetchImpl },
    );
    expect(moved.ok).toBe(true);
    const putCall = calls.find((c) => c.method === "PUT");
    expect(putCall?.params.idList).toBe("l_term");
  });

  it("supports raw API requests and blocks external URLs", async () => {
    const fetchImpl: FetchLike = async (input) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe("/1/boards/3E2U78Gn/actions");
      expect(url.searchParams.get("limit")).toBe("5");
      return jsonResponse([{ id: "act1" }]);
    };

    const res = await runTrelloCli(
      ["raw", "GET", "/boards/3E2U78Gn/actions", "--query", "limit=5"],
      { env: TEST_ENV, fetchImpl },
    );
    expect(res.ok).toBe(true);
    expect(res.data).toEqual([{ id: "act1" }]);

    await expect(
      runTrelloCli(["raw", "GET", "https://evil.example/steal"], {
        env: TEST_ENV,
        fetchImpl,
      }),
    ).rejects.toThrow(/relative path/);
  });

  it.runIf(canCreateSymlinks)(
    "executes run.ts and ensure.ts when invoked through a symlinked release path",
    () => {
      const assetsDir = path.dirname(fileURLToPath(import.meta.url));
      const skillDir = path.resolve(assetsDir, "..");
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orgops-trello-symlink-"));
      try {
        const linkedSkillDir = path.join(tmpDir, "current-trello-cli");
        fs.symlinkSync(skillDir, linkedSkillDir, "dir");

        const linkedRun = path.join(linkedSkillDir, "assets", "run.ts");
        const realRun = fs.realpathSync(path.join(assetsDir, "run.ts"));
        expect(isMainModule(pathToFileURL(realRun).href, linkedRun)).toBe(true);
        expect(
          isMainModule(
            pathToFileURL(realRun).href,
            path.join(linkedSkillDir, "assets", "ensure.ts"),
          ),
        ).toBe(false);

        const res = spawnSync(
          process.execPath,
          ["--import", "tsx", linkedRun, "--", "--version"],
          { encoding: "utf8" },
        );
        expect(res.status).toBe(0);
        const parsed = JSON.parse(res.stdout) as { ok: boolean; runtime: string };
        expect(parsed.ok).toBe(true);
        expect(parsed.runtime).toBe("orgops-direct-rest-v1");

        const linkedEnsure = path.join(linkedSkillDir, "assets", "ensure.ts");
        const ensureRes = spawnSync(
          process.execPath,
          ["--import", "tsx", linkedEnsure, "--", "--offline"],
          {
            encoding: "utf8",
            env: { ...process.env, TRELLO_API_KEY: "k", TRELLO_TOKEN: "t" },
          },
        );
        expect(ensureRes.status).toBe(0);
        const ensureParsed = JSON.parse(ensureRes.stdout) as {
          ok: boolean;
          hasApiKey: boolean;
          hasToken: boolean;
        };
        expect(ensureParsed.ok).toBe(true);
        expect(ensureParsed.hasApiKey).toBe(true);
        expect(ensureParsed.hasToken).toBe(true);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );
});
