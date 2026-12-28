import { beforeEach, afterEach, describe, expect, it } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { decryptSecret, encryptSecret, parseMasterKey } from "@orgops/crypto";
import { createDrizzleDb, migrate, openDb, schema } from "@orgops/db";
import { createApp } from "./app";

// These origins are synthetic in-process peers. Production has no implicit HTTP/private trust.
let priorFederationOrigins:string|undefined;
beforeEach(()=>{priorFederationOrigins=process.env.ORGOPS_FEDERATION_TRUSTED_ORIGINS;process.env.ORGOPS_FEDERATION_TRUSTED_ORIGINS='http://127.0.0.1:8787,http://home.test,http://localhost,http://localhost:8787,http://orgops.exe.xyz,http://peer.cleanup,http://peer.test,http://projection.test';});
afterEach(()=>{if(priorFederationOrigins===undefined)delete process.env.ORGOPS_FEDERATION_TRUSTED_ORIGINS;else process.env.ORGOPS_FEDERATION_TRUSTED_ORIGINS=priorFederationOrigins;});

type TestApp = ReturnType<typeof createApp>["app"];

async function createProcessTestAgent(
  app: TestApp,
  cookie: string,
  agentName: string,
) {
  const response = await app.request("http://localhost/api/agents", {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({
      name: agentName,
      modelId: "openai:gpt-4o-mini",
      workspacePath: `.orgops-data/workspaces/${agentName}`,
    }),
  });
  expect(response.status).toBe(201);
}

describe("api app", () => {
  it("serves an unauthenticated health endpoint", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
    });

    const res = await app.request("http://localhost/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status?: string; service?: string };
    expect(body.status).toBe("ok");
    expect(body.service).toBe("orgops-api");

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("does not inject admin when any human already exists", async () => {
    const db = openDb(":memory:");
    migrate(db);
    const orm = createDrizzleDb(db);
    const now = Date.now();
    orm
      .insert(schema.humans)
      .values({
        id: randomUUID(),
        username: "existing-user",
        password_hash: "seeded-password-hash",
        must_change_password: 0,
        created_at: now,
        updated_at: now,
        invited_by_human_id: null,
      })
      .run();

    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(401);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("seeds a system agent only when a provider model and API key are configured", async () => {
    const masterKey = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=";
    const previousMasterKey = process.env.ORGOPS_MASTER_KEY;
    const previousOpenAiKey = process.env.OPENAI_API_KEY;
    const previousAnthropicKey = process.env.ANTHROPIC_API_KEY;
    const previousMistralKey = process.env.MISTRAL_API_KEY;
    process.env.ORGOPS_MASTER_KEY = masterKey;
    process.env.OPENAI_API_KEY = "sk-test-openai";
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.MISTRAL_API_KEY;

    try {
      const unconfiguredDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
      const unconfiguredDb = openDb(":memory:");
      const unconfigured = createApp({
        db: unconfiguredDb,
        dataDir: unconfiguredDir,
        adminUser: "admin",
        adminPass: "admin",
      });
      const unconfiguredLogin = await unconfigured.app.request(
        "http://localhost/api/auth/login",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: "admin", password: "admin" }),
        },
      );
      const unconfiguredCookie = unconfiguredLogin.headers.get("set-cookie") ?? "";
      const missingModel = await unconfigured.app.request(
        "http://localhost/api/agents/system",
        { headers: { cookie: unconfiguredCookie } },
      );
      expect(missingModel.status).toBe(404);
      rmSync(unconfiguredDir, { recursive: true, force: true });

      const missingKeyDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
      const missingKeyDb = openDb(":memory:");
      delete process.env.ANTHROPIC_API_KEY;
      createApp({
        db: missingKeyDb,
        dataDir: missingKeyDir,
        adminUser: "admin",
        adminPass: "admin",
        systemAgentModel: "anthropic",
      });
      const missingKeyOrm = createDrizzleDb(missingKeyDb);
      expect(
        missingKeyOrm
          .select({ name: schema.agents.name })
          .from(schema.agents)
          .all(),
      ).toEqual([]);
      rmSync(missingKeyDir, { recursive: true, force: true });

      const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
      const db = openDb(":memory:");
      const { app } = createApp({
        db,
        dataDir,
        adminUser: "admin",
        adminPass: "admin",
        systemAgentModel: "openai:gpt-4o-mini",
      });
      const loginRes = await app.request("http://localhost/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "admin", password: "admin" }),
      });
      expect(loginRes.status).toBe(200);
      const cookie = loginRes.headers.get("set-cookie") ?? "";
      const agentRes = await app.request("http://localhost/api/agents/system", {
        headers: { cookie },
      });
      expect(agentRes.status).toBe(200);
      const agent = (await agentRes.json()) as {
        name?: string;
        agentRole?: string;
        modelId?: string;
        visibility?: string;
        desiredState?: string;
        workspacePath?: string;
      };
      expect(agent.name).toBe("system");
      expect(agent.agentRole).toBe("SYSTEM");
      expect(agent.modelId).toBe("openai:gpt-4o-mini");
      expect(agent.visibility).toBe("PUBLIC");
      expect(agent.desiredState).toBe("RUNNING");
      expect(agent.workspacePath).toBe(join(dataDir, "workspaces", "system"));

      const orm = createDrizzleDb(db);
      const secret = orm
        .select({
          name: schema.secrets.name,
          scopeType: schema.secrets.scope_type,
          ciphertext: schema.secrets.ciphertext_b64,
        })
        .from(schema.secrets)
        .where(eq(schema.secrets.name, "OPENAI_API_KEY"))
        .get() as
        | { name: string; scopeType: string; ciphertext: string }
        | undefined;
      expect(secret?.scopeType).toBe("public");
      expect(decryptSecret(parseMasterKey(masterKey), secret?.ciphertext ?? "")).toBe(
        "sk-test-openai",
      );
      const model = orm
        .select({
          provider: schema.models.provider,
          modelName: schema.models.model_name,
          enabled: schema.models.enabled,
        })
        .from(schema.models)
        .where(eq(schema.models.id, "openai:gpt-4o-mini"))
        .get() as
        | { provider: string; modelName: string; enabled: number }
        | undefined;
      expect(model).toEqual({
        provider: "openai",
        modelName: "gpt-4o-mini",
        enabled: 1,
      });
      const mistralDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
      const mistralDb = openDb(":memory:");
      process.env.MISTRAL_API_KEY = "sk-test-mistral";
      createApp({
        db: mistralDb,
        dataDir: mistralDir,
        adminUser: "admin",
        adminPass: "admin",
        systemAgentModel: "mistral:voxtral-mini-transcribe-realtime-3",
      });
      const mistralOrm = createDrizzleDb(mistralDb);
      const mistralModel = mistralOrm
        .select({
          provider: schema.models.provider,
          modelName: schema.models.model_name,
          defaultsJson: schema.models.defaults_json,
        })
        .from(schema.models)
        .where(eq(schema.models.id, "mistral:voxtral-mini-transcribe-realtime-3"))
        .get() as
        | { provider: string; modelName: string; defaultsJson: string }
        | undefined;
      expect(mistralModel?.provider).toBe("mistral");
      expect(JSON.parse(mistralModel?.defaultsJson ?? "{}").capabilities).toMatchObject({
        audioInput: true,
        realtimeAudioInput: true,
      });
      rmSync(mistralDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    } finally {
      if (previousMasterKey === undefined) delete process.env.ORGOPS_MASTER_KEY;
      else process.env.ORGOPS_MASTER_KEY = previousMasterKey;
      if (previousOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = previousOpenAiKey;
      if (previousAnthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = previousAnthropicKey;
      if (previousMistralKey === undefined) delete process.env.MISTRAL_API_KEY;
      else process.env.MISTRAL_API_KEY = previousMistralKey;
    }
  });

  it("seeds a Gemini 4 Neon system agent from GEMINI_API_KEY", async () => {
    const masterKey = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=";
    const previousMasterKey = process.env.ORGOPS_MASTER_KEY;
    const previousGoogleKey = process.env.GOOGLE_API_KEY;
    const previousGeminiKey = process.env.GEMINI_API_KEY;
    process.env.ORGOPS_MASTER_KEY = masterKey;
    delete process.env.GOOGLE_API_KEY;
    process.env.GEMINI_API_KEY = "gemini-test-key";
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    try {
      const db = openDb(":memory:");
      createApp({
        db,
        dataDir,
        adminUser: "admin",
        adminPass: "admin",
        systemAgentModel: "gemini",
      });
      const orm = createDrizzleDb(db);
      const agent = orm
        .select({ modelId: schema.agents.model_id })
        .from(schema.agents)
        .where(eq(schema.agents.name, "system"))
        .get() as { modelId: string } | undefined;
      expect(agent?.modelId).toBe("google:gemini-4-neon");
      const secret = orm
        .select({ ciphertext: schema.secrets.ciphertext_b64 })
        .from(schema.secrets)
        .where(eq(schema.secrets.name, "GOOGLE_API_KEY"))
        .get() as { ciphertext: string } | undefined;
      expect(decryptSecret(parseMasterKey(masterKey), secret?.ciphertext ?? "")).toBe(
        "gemini-test-key",
      );
      const model = orm
        .select({ defaultsJson: schema.models.defaults_json })
        .from(schema.models)
        .where(eq(schema.models.id, "google:gemini-4-neon"))
        .get() as { defaultsJson: string } | undefined;
      expect(JSON.parse(model?.defaultsJson ?? "{}").capabilities).toMatchObject({
        contextWindowTokens: 1_000_000,
        toolCalling: true,
      });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
      if (previousMasterKey === undefined) delete process.env.ORGOPS_MASTER_KEY;
      else process.env.ORGOPS_MASTER_KEY = previousMasterKey;
      if (previousGoogleKey === undefined) delete process.env.GOOGLE_API_KEY;
      else process.env.GOOGLE_API_KEY = previousGoogleKey;
      if (previousGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = previousGeminiKey;
    }
  });

  it("does not seed a system agent when any agent already exists", async () => {
    const masterKey = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=";
    const previousMasterKey = process.env.ORGOPS_MASTER_KEY;
    const previousOpenAiKey = process.env.OPENAI_API_KEY;
    process.env.ORGOPS_MASTER_KEY = masterKey;
    process.env.OPENAI_API_KEY = "sk-test-openai";

    try {
      const db = openDb(":memory:");
      migrate(db);
      const orm = createDrizzleDb(db);
      const now = Date.now();
      orm
        .insert(schema.agents)
        .values({
          id: randomUUID(),
          name: "existing-agent",
          model_id: "openai:gpt-4o-mini",
          workspace_path: "/tmp/existing-workspace",
          created_at: now,
          updated_at: now,
        })
        .run();

      const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
      createApp({
        db,
        dataDir,
        adminUser: "admin",
        adminPass: "admin",
        systemAgentModel: "openai:gpt-4o-mini",
      });
      const names = orm
        .select({ name: schema.agents.name })
        .from(schema.agents)
        .all()
        .map((row) => row.name);
      expect(names).toEqual(["existing-agent"]);
      expect(orm.select({ id: schema.secrets.id }).from(schema.secrets).all()).toEqual([]);
      rmSync(dataDir, { recursive: true, force: true });
    } finally {
      if (previousMasterKey === undefined) delete process.env.ORGOPS_MASTER_KEY;
      else process.env.ORGOPS_MASTER_KEY = previousMasterKey;
      if (previousOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = previousOpenAiKey;
    }
  });

  it("publishes workspace folders through direct-local and snapshot revisions", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const workspaceDir = join(dataDir, "workspace-publication-agent");
    mkdirSync(join(workspaceDir, "dist"), { recursive: true });
    writeFileSync(join(workspaceDir, "dist", "index.html"), "<h1>direct</h1>", "utf-8");
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
    });
    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const runnerRegisterRes = await app.request("http://localhost/api/runners/register", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-orgops-runner-token": "dev-runner-token",
      },
      body: JSON.stringify({
        displayName: "local-runner",
        hostname: hostname(),
        platform: process.platform,
        arch: process.arch,
      }),
    });
    expect(runnerRegisterRes.status).toBe(201);
    const runnerPayload = (await runnerRegisterRes.json()) as { runner?: { id?: string } };
    const localRunnerId = runnerPayload.runner?.id ?? "";

    const agentRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "workspace-publisher",
        modelId: "openai:gpt-4o-mini",
        workspacePath: workspaceDir,
        assignedRunnerId: localRunnerId,
      }),
    });
    expect(agentRes.status).toBe(201);

    const directRes = await app.request(
      "http://localhost/api/agents/workspace-publisher/publications",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          publicPath: "/preview/workspace-publisher/",
          sourcePath: "dist",
        }),
      },
    );
    expect(directRes.status).toBe(201);
    const directPublication = (await directRes.json()) as { syncMode?: string; publicPath?: string };
    expect(directPublication.syncMode).toBe("DIRECT_LOCAL");
    expect(directPublication.publicPath).toBe("/preview/workspace-publisher/");
    const directPublic = await app.request("http://localhost/preview/workspace-publisher/");
    expect(directPublic.status).toBe(200);
    expect(await directPublic.text()).toBe("<h1>direct</h1>");

    const rootPublishRes = await app.request(
      "http://localhost/api/agents/workspace-publisher/publications",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          publicPath: "/agents/root-blocked/dist/",
          sourcePath: ".",
        }),
      },
    );
    expect(rootPublishRes.status).toBe(400);

    const snapshotAgentRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "snapshot-publisher",
        modelId: "openai:gpt-4o-mini",
        workspacePath: join(dataDir, "snapshot-workspace"),
        assignedRunnerId: "remote-runner",
      }),
    });
    expect(snapshotAgentRes.status).toBe(201);

    const snapshotRes = await app.request(
      "http://localhost/api/agents/snapshot-publisher/publications",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          slug: "snapshot-slug",
          publicPath: "/agents/snapshot-publisher/site/",
          sourcePath: "dist",
          authType: "PASSWORD",
          password: "publish-pass",
        }),
      },
    );
    expect(snapshotRes.status).toBe(201);
    const snapshotPublication = (await snapshotRes.json()) as { id: string; syncMode?: string };
    expect(snapshotPublication.syncMode).toBe("SNAPSHOT");

    const syncRes = await app.request(
      "http://localhost/api/workspace-publications/sync?runnerId=remote-runner",
      { headers: { "x-orgops-runner-token": "dev-runner-token" } },
    );
    expect(syncRes.status).toBe(200);
    const syncPayload = (await syncRes.json()) as { publications: Array<{ id: string }> };
    expect(syncPayload.publications.some((publication) => publication.id === snapshotPublication.id)).toBe(
      true,
    );

    const bytes = Buffer.from("<h1>snapshot</h1>", "utf-8");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const files = [{ path: "index.html", sha256, size: bytes.byteLength, mime: "text/html" }];
    const missingRes = await app.request(
      `http://localhost/api/workspace-publications/${snapshotPublication.id}/blobs/missing`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-orgops-runner-token": "dev-runner-token",
        },
        body: JSON.stringify({ files }),
      },
    );
    expect(missingRes.status).toBe(200);
    expect(await missingRes.json()).toEqual({ missing: [sha256] });

    const blobRes = await app.request(
      `http://localhost/api/workspace-publications/${snapshotPublication.id}/blobs/${sha256}`,
      {
        method: "PUT",
        headers: { "x-orgops-runner-token": "dev-runner-token" },
        body: bytes,
      },
    );
    expect(blobRes.status).toBe(200);

    const revisionRes = await app.request(
      `http://localhost/api/workspace-publications/${snapshotPublication.id}/revisions`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-orgops-runner-token": "dev-runner-token",
        },
        body: JSON.stringify({ files, createdByAgentName: "snapshot-publisher" }),
      },
    );
    expect(revisionRes.status).toBe(200);

    const unauthenticatedPublic = await app.request(
      "http://localhost/agents/snapshot-publisher/site/",
    );
    expect(unauthenticatedPublic.status).toBe(200);
    expect(await unauthenticatedPublic.text()).toContain("This published folder is password protected.");
    const wrongPassword = await app.request("http://localhost/agents/snapshot-publisher/site/", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password: "wrong" }).toString(),
    });
    expect(wrongPassword.status).toBe(401);
    const formLogin = await app.request("http://localhost/agents/snapshot-publisher/site/", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password: "publish-pass" }).toString(),
    });
    expect(formLogin.status).toBe(303);
    const authCookie = formLogin.headers.get("set-cookie") ?? "";
    const cookiePublic = await app.request("http://localhost/agents/snapshot-publisher/site/", {
      headers: { cookie: authCookie },
    });
    expect(cookiePublic.status).toBe(200);
    expect(await cookiePublic.text()).toBe("<h1>snapshot</h1>");
    const authenticatedPublic = await app.request(
      "http://localhost/agents/snapshot-publisher/site/",
      {
        headers: {
          authorization: `Basic ${Buffer.from("viewer:publish-pass").toString("base64")}`,
        },
      },
    );
    expect(authenticatedPublic.status).toBe(200);
    expect(await authenticatedPublic.text()).toBe("<h1>snapshot</h1>");

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("registers runners and filters agents by assigned runner", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const registerRes = await app.request("http://localhost/api/runners/register", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-orgops-runner-token": "test-token",
      },
      body: JSON.stringify({
        displayName: "runner-main",
      }),
    });
    expect(registerRes.status).toBe(201);
    const registerBody = (await registerRes.json()) as {
      runner?: { id?: string };
    };
    const runnerId = registerBody.runner?.id ?? "";
    expect(runnerId.length).toBeGreaterThan(0);

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createAssignedRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "assigned-agent",
        modelId: "openai:gpt-4o-mini",
        workspacePath: ".orgops-data/workspaces/assigned-agent",
        assignedRunnerId: runnerId,
      }),
    });
    expect(createAssignedRes.status).toBe(201);

    const createUnassignedRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "unassigned-agent",
        modelId: "openai:gpt-4o-mini",
        workspacePath: ".orgops-data/workspaces/unassigned-agent",
      }),
    });
    expect(createUnassignedRes.status).toBe(201);

    const listAssignedRes = await app.request(
      `http://localhost/api/agents?assignedRunnerId=${encodeURIComponent(runnerId)}`,
      {
        headers: { "x-orgops-runner-token": "test-token" },
      },
    );
    expect(listAssignedRes.status).toBe(200);
    const assignedList = (await listAssignedRes.json()) as Array<{ name: string }>;
    expect(assignedList.map((agent) => agent.name)).toEqual(["assigned-agent"]);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("copies and moves agents through management endpoints", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createSourceRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "source-agent",
        modelId: "openai:gpt-4o-mini",
        workspacePath: ".orgops-data/workspaces/source-agent",
        assignedRunnerId: "runner-a",
        enabledSkills: ["slack"],
        alwaysPreloadedSkills: ["slack"],
      }),
    });
    expect(createSourceRes.status).toBe(201);

    const channelRes = await app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "copy-membership-channel" }),
    });
    expect(channelRes.status).toBe(201);
    const channel = (await channelRes.json()) as { id: string };
    const subscribeRes = await app.request(
      `http://localhost/api/channels/${encodeURIComponent(channel.id)}/subscribe`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ subscriberType: "AGENT", subscriberId: "source-agent" }),
      },
    );
    expect(subscribeRes.status).toBe(200);

    const copyRes = await app.request("http://localhost/api/agents/source-agent/copy", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "copied-agent",
        assignedRunnerId: "runner-b",
        copyChannelMemberships: true,
      }),
    });
    expect(copyRes.status).toBe(201);

    const copiedRes = await app.request("http://localhost/api/agents/copied-agent", {
      headers: { cookie },
    });
    expect(copiedRes.status).toBe(200);
    const copied = (await copiedRes.json()) as {
      assignedRunnerId?: string | null;
      desiredState?: string;
      runtimeState?: string;
      workspacePath?: string;
      enabledSkills?: string[];
    };
    expect(copied.assignedRunnerId).toBe("runner-b");
    expect(copied.desiredState).toBe("STOPPED");
    expect(copied.runtimeState).toBe("STOPPED");
    expect(copied.workspacePath).toContain("copied-agent");
    expect(copied.enabledSkills).toEqual(["slack"]);

    const orm = createDrizzleDb(db);
    const copiedMembership = orm
      .select()
      .from(schema.channelSubscriptions)
      .where(
        and(
          eq(schema.channelSubscriptions.channel_id, channel.id),
          eq(schema.channelSubscriptions.subscriber_type, "AGENT"),
          eq(schema.channelSubscriptions.subscriber_id, "copied-agent"),
        ),
      )
      .get();
    expect(copiedMembership).toBeTruthy();

    const moveRes = await app.request("http://localhost/api/agents/copied-agent/move", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ assignedRunnerId: "runner-c" }),
    });
    expect(moveRes.status).toBe(200);
    const moved = (await moveRes.json()) as { assignedRunnerId?: string; runtimeState?: string };
    expect(moved.assignedRunnerId).toBe("runner-c");
    expect(moved.runtimeState).toBe("STOPPED");

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("copies memory with an agent and stops processes when the agent is moved", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
    });
    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    const cookie = loginRes.headers.get("set-cookie") ?? "";
    const createRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "memory-agent",
        modelId: "openai:gpt-4o-mini",
        workspacePath: ".orgops-data/workspaces/memory-agent",
        desiredState: "RUNNING",
      }),
    });
    expect(createRes.status).toBe(201);
    const channelRes = await app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "memory-channel" }),
    });
    expect(channelRes.status).toBe(201);
    const channel = (await channelRes.json()) as { id: string };
    const orm = createDrizzleDb(db);
    const now = Date.now();
    orm.insert(schema.channelMemoryRecent).values({
      agent_name: "memory-agent",
      channel_id: channel.id,
      summary_text: "channel recent",
      window_start_at: now,
      last_processed_at: now,
      last_processed_event_id: null,
      version: 2,
      created_at: now,
      updated_at: now,
    }).run();
    orm.insert(schema.channelMemoryFull).values({
      agent_name: "memory-agent",
      channel_id: channel.id,
      summary_text: "channel full",
      last_processed_at: now,
      last_processed_event_id: null,
      version: 3,
      created_at: now,
      updated_at: now,
    }).run();
    orm.insert(schema.crossChannelMemoryRecent).values({
      agent_name: "memory-agent",
      summary_text: "cross recent",
      window_start_at: now,
      last_processed_at: now,
      last_processed_event_id: null,
      version: 4,
      created_at: now,
      updated_at: now,
    }).run();
    orm.insert(schema.crossChannelMemoryFull).values({
      agent_name: "memory-agent",
      summary_text: "cross full",
      last_processed_at: now,
      last_processed_event_id: null,
      version: 5,
      created_at: now,
      updated_at: now,
    }).run();

    const copyRes = await app.request("http://localhost/api/agents/memory-agent/copy", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "memory-copy" }),
    });
    expect(copyRes.status).toBe(201);
    const copied = (await copyRes.json()) as { crossChannelCopied?: number; channelsCopied?: number };
    expect(copied.crossChannelCopied).toBe(2);
    expect(copied.channelsCopied).toBe(1);
    const copiedChannel = orm
      .select()
      .from(schema.channelMemoryRecent)
      .where(eq(schema.channelMemoryRecent.agent_name, "memory-copy"))
      .get() as { summary_text: string; channel_id: string };
    expect(copiedChannel.summary_text).toBe("channel recent");
    expect(copiedChannel.channel_id).toBe(channel.id);
    const copiedCross = orm
      .select()
      .from(schema.crossChannelMemoryFull)
      .where(eq(schema.crossChannelMemoryFull.agent_name, "memory-copy"))
      .get() as { summary_text: string };
    expect(copiedCross.summary_text).toBe("cross full");

    const processRes = await app.request("http://localhost/api/processes", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        id: randomUUID(),
        agentName: "memory-agent",
        cmd: "sleep 30",
        cwd: dataDir,
        pid: null,
        state: "RUNNING",
        startedAt: now,
      }),
    });
    expect(processRes.status).toBe(201);
    const moveRes = await app.request("http://localhost/api/agents/memory-agent/move", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ assignedRunnerId: "runner-b" }),
    });
    expect(moveRes.status).toBe(200);
    const moved = (await moveRes.json()) as { stoppedProcessCount?: number; runtimeState?: string };
    expect(moved.stoppedProcessCount).toBe(1);
    expect(moved.runtimeState).toBe("STARTING");
    const processRow = orm
      .select()
      .from(schema.processes)
      .where(eq(schema.processes.agent_name, "memory-agent"))
      .get() as { state: string };
    expect(processRow.state).toBe("EXITED");

    const peerDir = mkdtempSync(join(tmpdir(), "orgops-api-peer-"));
    const peerDb = openDb(":memory:");
    const { app: peerApp } = createApp({
      db: peerDb,
      dataDir: peerDir,
      adminUser: "admin",
      adminPass: "admin",
    });
    const peerLogin = await peerApp.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    const peerCookie = peerLogin.headers.get("set-cookie") ?? "";
    const peerChannel = await peerApp.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: peerCookie },
      body: JSON.stringify({ name: "memory-channel" }),
    });
    expect(peerChannel.status).toBe(201);
    const peerChannelBody = (await peerChannel.json()) as { id: string };
    const bundleRes = await app.request("http://localhost/api/agents/memory-agent/transfer", {
      headers: { cookie },
    });
    const bundle = (await bundleRes.json()) as { agent: { name?: string; assignedRunnerId?: string | null } };
    bundle.agent.name = "memory-peer";
    bundle.agent.assignedRunnerId = null;
    const peerInstance = await peerApp.request("http://localhost/api/federation/instances", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: peerCookie },
      body: JSON.stringify({ name: "home", baseUrl: "http://127.0.0.1:8787", metadata:{allowedAgentImports:["memory-peer","federated-agent"]} }),
    });
    const peer = (await peerInstance.json()) as { inboundToken: string };
    const importRes = await peerApp.request("http://localhost/api/federation/agents/transfer", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${peer.inboundToken}`,
      },
      body: JSON.stringify({...bundle,secrets:[]}),
    });
    expect(importRes.status).toBe(201);
    const peerOrm = createDrizzleDb(peerDb);
    const peerMemory = peerOrm
      .select()
      .from(schema.channelMemoryFull)
      .where(eq(schema.channelMemoryFull.agent_name, "memory-peer"))
      .get() as { channel_id: string; summary_text: string };
    expect(peerMemory.summary_text).toBe("channel full");
    expect(peerMemory.channel_id).toBe(peerChannelBody.id);
    expect(peerMemory.channel_id).not.toBe(channel.id);

    rmSync(dataDir, { recursive: true, force: true });
    rmSync(peerDir, { recursive: true, force: true });
  });

  it("copies private secrets locally and transfers skills and files without secrets across federation", async () => {
    const previousMasterKey = process.env.ORGOPS_MASTER_KEY;
    process.env.ORGOPS_MASTER_KEY = Buffer.alloc(32, 7).toString("base64");
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const peerDir = mkdtempSync(join(tmpdir(), "orgops-api-peer-"));
    try {
      mkdirSync(join(dataDir, "skills", "repo-skill"), { recursive: true });
      writeFileSync(
        join(dataDir, "skills", "repo-skill", "SKILL.md"),
        "---\nname: repo-skill\ndescription: Shared repo skill\n---\n# Repo\n",
      );
      mkdirSync(join(dataDir, "agent-skills", "local-skill"), { recursive: true });
      writeFileSync(
        join(dataDir, "agent-skills", "local-skill", "SKILL.md"),
        "---\nname: local-skill\ndescription: Agent local skill\n---\n# Local\n",
      );
      mkdirSync(join(peerDir, "skills", "repo-skill"), { recursive: true });
      writeFileSync(
        join(peerDir, "skills", "repo-skill", "SKILL.md"),
        "---\nname: repo-skill\ndescription: Shared repo skill\n---\n# Repo\n",
      );
      const sourceWorkspace = join(dataDir, "workspaces", "source-agent");
      mkdirSync(sourceWorkspace, { recursive: true });
      writeFileSync(join(sourceWorkspace, "notes.txt"), "workspace-note");

      const db = openDb(":memory:");
      const { app } = createApp({
        db,
        dataDir,
        projectRoot: dataDir,
        adminUser: "admin",
        adminPass: "admin",
      });
      const loginRes = await app.request("http://localhost/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "admin", password: "admin" }),
      });
      const cookie = loginRes.headers.get("set-cookie") ?? "";
      const createRes = await app.request("http://localhost/api/agents", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          name: "source-agent",
          modelId: "openai:gpt-4o-mini",
          workspacePath: sourceWorkspace,
          enabledSkills: ["repo-skill", "local-skill"],
          alwaysPreloadedSkills: ["local-skill"],
          additionalSkillRoots: [join(dataDir, "agent-skills")],
        }),
      });
      expect(createRes.status).toBe(201);

      for (const secret of [
        { key: "ONLY_KEY", value: "agent-only", scopeType: "private", scopeId: "source-agent" },
        { key: "SHARED_KEY", value: "agent-override", scopeType: "private", scopeId: "source-agent" },
        { key: "SHARED_KEY", value: "public-value", scopeType: "public" },
      ]) {
        const secretRes = await app.request("http://localhost/api/secrets", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify(secret),
        });
        expect(secretRes.status).toBe(201);
      }

      const copyRes = await app.request("http://localhost/api/agents/source-agent/copy", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ name: "copied-agent" }),
      });
      expect(copyRes.status).toBe(201);
      const copiedBody = (await copyRes.json()) as {
        workspaceFilesWritten?: number;
        skillsInstalled?: string[];
        skillsReusedFromRepo?: string[];
        secretsCopied?: number;
        secretsReusedFromShared?: number;
      };
      expect(copiedBody.workspaceFilesWritten).toBe(1);
      expect(copiedBody.skillsInstalled).toEqual(["local-skill"]);
      expect(copiedBody.skillsReusedFromRepo).toEqual(["repo-skill"]);
      expect(copiedBody.secretsCopied).toBe(1);
      expect(copiedBody.secretsReusedFromShared).toBe(1);

      const copiedWorkspace = join(dataDir, ".orgops-data", "workspaces", "copied-agent");
      expect(readFileSync(join(copiedWorkspace, "notes.txt"), "utf8")).toBe("workspace-note");
      expect(existsSync(join(copiedWorkspace, "skills", "local-skill", "SKILL.md"))).toBe(true);
      expect(existsSync(join(copiedWorkspace, "skills", "repo-skill", "SKILL.md"))).toBe(false);

      const orm = createDrizzleDb(db);
      const copiedSecrets = orm
        .select()
        .from(schema.secrets)
        .where(and(eq(schema.secrets.scope_type, "private"), eq(schema.secrets.scope_id, "copied-agent")))
        .all() as Array<{ name: string; ciphertext_b64: string }>;
      expect(copiedSecrets.map((row) => row.name)).toEqual(["ONLY_KEY"]);
      expect(decryptSecret(parseMasterKey(process.env.ORGOPS_MASTER_KEY), copiedSecrets[0].ciphertext_b64)).toBe(
        "agent-only",
      );

      const bundleRes = await app.request("http://localhost/api/agents/source-agent/transfer", {
        headers: { cookie },
      });
      expect(bundleRes.status).toBe(200);
      const bundle = (await bundleRes.json()) as {
        agent: { name?: string; assignedRunnerId?: string | null };
        secrets: Array<{ name: string }>;
      };
      bundle.agent.name = "federated-agent";
      bundle.agent.assignedRunnerId = null;

      const peerDb = openDb(":memory:");
      const { app: peerApp } = createApp({
        db: peerDb,
        dataDir: peerDir,
        projectRoot: peerDir,
        adminUser: "admin",
        adminPass: "admin",
      });
      const peerLogin = await peerApp.request("http://localhost/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "admin", password: "admin" }),
      });
      const peerCookie = peerLogin.headers.get("set-cookie") ?? "";
      const publicSecret = await peerApp.request("http://localhost/api/secrets", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: peerCookie },
        body: JSON.stringify({ key: "SHARED_KEY", value: "peer-public", scopeType: "public" }),
      });
      expect(publicSecret.status).toBe(201);
      const peerRes = await peerApp.request("http://localhost/api/federation/instances", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: peerCookie },
        body: JSON.stringify({ name: "home", baseUrl: "http://127.0.0.1:8787", metadata:{allowedAgentImports:["memory-peer","federated-agent"]} }),
      });
      expect(peerRes.status).toBe(201);
      const peer = (await peerRes.json()) as { inboundToken: string };
      const importRes = await peerApp.request("http://localhost/api/federation/agents/transfer", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${peer.inboundToken}`,
        },
        body: JSON.stringify({...bundle,secrets:[]}),
      });
      expect(importRes.status).toBe(201);
      const imported = (await importRes.json()) as {
        skillsInstalled?: string[];
        skillsReusedFromRepo?: string[];
        secretsCopied?: { copied: number; skippedShared: number };
      };
      expect(imported.skillsInstalled).toEqual(["local-skill"]);
      expect(imported.skillsReusedFromRepo).toEqual(["repo-skill"]);
      expect(imported.secretsCopied).toEqual({ copied: 0, skippedShared: 0 });
      const importedAgent = await peerApp.request("http://localhost/api/agents/federated-agent", {
        headers: { cookie: peerCookie },
      });
      expect(importedAgent.status).toBe(200);
      const importedBody = (await importedAgent.json()) as {
        enabledSkills?: string[];
        alwaysPreloadedSkills?: string[];
      };
      expect(importedBody.enabledSkills).toEqual(["repo-skill", "local-skill"]);
      expect(importedBody.alwaysPreloadedSkills).toEqual(["local-skill"]);
    } finally {
      if (previousMasterKey === undefined) delete process.env.ORGOPS_MASTER_KEY;
      else process.env.ORGOPS_MASTER_KEY = previousMasterKey;
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(peerDir, { recursive: true, force: true });
    }
  });

  it("stores federated channel projections", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const instanceRes = await app.request("http://localhost/api/federation/instances", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "peer-a", baseUrl: "https://peer.example/" }),
    });
    expect(instanceRes.status).toBe(201);
    const instance = (await instanceRes.json()) as { id: string };

    const projectionRes = await app.request("http://localhost/api/federation/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        role: "REMOTE_PROJECTION",
        homeInstanceId: instance.id,
        remoteChannelId: "remote-channel-1",
        localName: "peer-a-shared",
      }),
    });
    expect(projectionRes.status).toBe(201);
    const projection = (await projectionRes.json()) as { localChannelId: string; role: string };
    expect(projection.role).toBe("REMOTE_PROJECTION");

    const listRes = await app.request("http://localhost/api/federation/channels", {
      headers: { cookie },
    });
    expect(listRes.status).toBe(200);
    const links = (await listRes.json()) as Array<{
      localChannelId: string;
      localChannelName: string;
      remoteChannelId: string;
      role: string;
    }>;
    expect(links).toEqual([
      expect.objectContaining({
        localChannelId: projection.localChannelId,
        localChannelName: "peer-a-shared",
        remoteChannelId: "remote-channel-1",
        role: "REMOTE_PROJECTION",
      }),
    ]);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("forwards remote projection posts to the home channel and syncs canonical events", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "orgops-api-home-"));
    const projectionDir = mkdtempSync(join(tmpdir(), "orgops-api-projection-"));
    const homeDb = openDb(":memory:");
    const projectionDb = openDb(":memory:");
    const home = createApp({
      db: homeDb,
      dataDir: homeDir,
      adminUser: "admin",
      adminPass: "admin",
    });
    const projection = createApp({
      db: projectionDb,
      dataDir: projectionDir,
      adminUser: "admin",
      adminPass: "admin",
    });

    const homeLogin = await home.app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    const projectionLogin = await projection.app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    const homeCookie = homeLogin.headers.get("set-cookie") ?? "";
    const projectionCookie = projectionLogin.headers.get("set-cookie") ?? "";

    const homePeerRes = await home.app.request("http://localhost/api/federation/instances", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: homeCookie },
      body: JSON.stringify({ name: "projection", baseUrl: "http://projection.test" }),
    });
    expect(homePeerRes.status).toBe(201);
    const homePeer = (await homePeerRes.json()) as { id: string; inboundToken: string };

    const projectionPeerRes = await projection.app.request(
      "http://localhost/api/federation/instances",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: projectionCookie },
        body: JSON.stringify({
          name: "home",
          baseUrl: "http://home.test",
          outboundToken: homePeer.inboundToken,
        }),
      },
    );
    expect(projectionPeerRes.status).toBe(201);
    const projectionPeer = (await projectionPeerRes.json()) as { id: string; inboundToken: string };
    const homeOutboundRes = await home.app.request(
      `http://localhost/api/federation/instances/${encodeURIComponent(homePeer.id)}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie: homeCookie },
        body: JSON.stringify({ outboundToken: projectionPeer.inboundToken }),
      },
    );
    expect(homeOutboundRes.status).toBe(200);

    const homeChannelRes = await home.app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: homeCookie },
      body: JSON.stringify({ name: "home-shared" }),
    });
    expect(homeChannelRes.status).toBe(201);
    const homeChannel = (await homeChannelRes.json()) as { id: string };
    expect((await home.app.request(`/api/federation/instances/${homePeer.id}`,{method:'PATCH',headers:{'content-type':'application/json',cookie:homeCookie},body:JSON.stringify({metadata:{allowedChannelIds:[homeChannel.id]}})})).status).toBe(200);
    const markHomeRes = await home.app.request("http://localhost/api/federation/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: homeCookie },
      body: JSON.stringify({ role: "LOCAL_HOME", localChannelId: homeChannel.id }),
    });
    expect(markHomeRes.status).toBe(201);

    const projectionLinkRes = await projection.app.request(
      "http://localhost/api/federation/channels",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: projectionCookie },
        body: JSON.stringify({
          role: "REMOTE_PROJECTION",
          homeInstanceId: projectionPeer.id,
          remoteChannelId: homeChannel.id,
          localName: "home-shared-projection",
        }),
      },
    );
    expect(projectionLinkRes.status).toBe(201);
    const projectionLink = (await projectionLinkRes.json()) as { localChannelId: string };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (url.hostname === "home.test") {
        const headers: Record<string, string> = {};
        new Headers(init?.headers).forEach((value, key) => {
          headers[key] = value;
        });
        return home.app.request(`http://localhost${url.pathname}${url.search}`, {
          ...(init as any),
          headers,
        });
      }
      if (url.hostname === "projection.test") {
        const headers: Record<string, string> = {};
        new Headers(init?.headers).forEach((value, key) => {
          headers[key] = value;
        });
        return projection.app.request(`http://localhost${url.pathname}${url.search}`, {
          ...(init as any),
          headers,
        });
      }
      return originalFetch(input as any, init);
    }) as typeof fetch;

    try {
      const registrationRetryRes = await projection.app.request(
        "http://localhost/api/federation/channels",
        {
          method: "POST",
          headers: { "content-type": "application/json", cookie: projectionCookie },
          body: JSON.stringify({
            role: "REMOTE_PROJECTION",
            localChannelId: projectionLink.localChannelId,
            homeInstanceId: projectionPeer.id,
            remoteChannelId: homeChannel.id,
          }),
        },
      );
      expect(registrationRetryRes.status).toBe(201);

      const projectedPostRes = await projection.app.request("http://localhost/api/events", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: projectionCookie },
        body: JSON.stringify({
          type: "message.created",
          source: "human:admin",
          channelId: projectionLink.localChannelId,
          payload: { text: "hello from projection" },
        }),
      });
      expect(projectedPostRes.status).toBe(201);

      const homeEventsRes = await home.app.request(
        `http://localhost/api/events?channelId=${encodeURIComponent(homeChannel.id)}&limit=10`,
        { headers: { cookie: homeCookie } },
      );
      const homeEvents = (await homeEventsRes.json()) as Array<{ payload?: { text?: string } }>;
      expect(homeEvents.map((event) => event.payload?.text)).toEqual(["hello from projection"]);
      expect(homeEvents[0]?.payload).toEqual({ text: "hello from projection" });

      const homeSecondRes = await home.app.request("http://localhost/api/events", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: homeCookie },
        body: JSON.stringify({
          type: "message.created",
          source: "human:admin",
          channelId: homeChannel.id,
          payload: { text: "hello from home" },
        }),
      });
      expect(homeSecondRes.status).toBe(201);

      let projectedEvents: Array<{ payload?: { text?: string } }> = [];
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const projectedEventsRes = await projection.app.request(
          `http://localhost/api/events?channelId=${encodeURIComponent(
            projectionLink.localChannelId,
          )}&limit=10`,
          { headers: { cookie: projectionCookie } },
        );
        projectedEvents = (await projectedEventsRes.json()) as Array<{ payload?: { text?: string } }>;
        if (projectedEvents.length >= 2) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(projectedEvents.map((event) => event.payload?.text)).toEqual([
        "hello from projection",
        "hello from home",
      ]);
      expect(projectedEvents.map((event) => event.payload)).toEqual([
        { text: "hello from projection" },
        { text: "hello from home" },
      ]);

      const syncRes = await projection.app.request(
        `http://localhost/api/federation/channels/${encodeURIComponent(
          projectionLink.localChannelId,
        )}/sync`,
        { method: "POST", headers: { cookie: projectionCookie } },
      );
      expect(syncRes.status).toBe(200);
      const sync = (await syncRes.json()) as { inserted: number };
      expect(sync.inserted).toBe(0);

      const projectedEventsRes = await projection.app.request(
        `http://localhost/api/events?channelId=${encodeURIComponent(
          projectionLink.localChannelId,
        )}&limit=10`,
        { headers: { cookie: projectionCookie } },
      );
      const projectedEventsAfterSync = (await projectedEventsRes.json()) as Array<{
        payload?: { text?: string };
      }>;
      expect(projectedEventsAfterSync.map((event) => event.payload?.text)).toEqual([
        "hello from projection",
        "hello from home",
      ]);
    } finally {
      globalThis.fetch = originalFetch;
      rmSync(homeDir, { recursive: true, force: true });
      rmSync(projectionDir, { recursive: true, force: true });
    }
  });

  it("joins a federated channel from a copied home URL", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "orgops-api-home-"));
    const peerDir = mkdtempSync(join(tmpdir(), "orgops-api-peer-"));
    const home = createApp({
      db: openDb(":memory:"),
      dataDir: homeDir,
      adminUser: "admin",
      adminPass: "admin",
    });
    const peerDb = openDb(":memory:");
    const peer = createApp({
      db: peerDb,
      dataDir: peerDir,
      adminUser: "admin",
      adminPass: "admin",
    });
    const homeLogin = await home.app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    const peerLogin = await peer.app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    const homeCookie = homeLogin.headers.get("set-cookie") ?? "";
    const peerCookie = peerLogin.headers.get("set-cookie") ?? "";
    const homeChannelRes = await home.app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: homeCookie },
      body: JSON.stringify({ name: "join-home" }),
    });
    const homeChannel = (await homeChannelRes.json()) as { id: string };
    const subscribeRes = await home.app.request(
      `http://localhost/api/channels/${encodeURIComponent(homeChannel.id)}/subscribe`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: homeCookie },
        body: JSON.stringify({ subscriberType: "HUMAN", subscriberId: "admin" }),
      },
    );
    expect(subscribeRes.status).toBe(200);
    await home.app.request("http://localhost/api/federation/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: homeCookie },
      body: JSON.stringify({ role: "LOCAL_HOME", localChannelId: homeChannel.id }),
    });
    const joinLinkRes = await home.app.request(
      `http://localhost/api/federation/channels/${encodeURIComponent(homeChannel.id)}/join-link`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: homeCookie,
          "x-forwarded-proto": "http",
          "x-forwarded-host": "home.test",
        },
        body: JSON.stringify({}),
      },
    );
    expect(joinLinkRes.status).toBe(200);
    const joinLink = (await joinLinkRes.json()) as { joinUrl: string };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (url.hostname === "home.test") {
        const headers: Record<string, string> = {};
        new Headers(init?.headers).forEach((value, key) => {
          headers[key] = value;
        });
        return home.app.request(`http://localhost${url.pathname}${url.search}`, {
          ...(init as any),
          headers,
        });
      }
      return originalFetch(input as any, init);
    }) as typeof fetch;
    try {
      const joinRes = await peer.app.request("http://localhost/api/federation/join", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: peerCookie },
        body: JSON.stringify({
          joinUrl: joinLink.joinUrl,
          peerBaseUrl: "http://peer.test",
          localName: "joined-home",
        }),
      });
      expect(joinRes.status).toBe(201);
      const joined = (await joinRes.json()) as {
        localChannelId: string;
        registeredWithHome: boolean;
      };
      expect(joined.registeredWithHome).toBe(true);

      const peerLinksRes = await peer.app.request("http://localhost/api/federation/channels", {
        headers: { cookie: peerCookie },
      });
      const peerLinks = (await peerLinksRes.json()) as Array<{
        localChannelId: string;
        role: string;
        remoteChannelId: string;
      }>;
      expect(peerLinks).toEqual([
        expect.objectContaining({
          localChannelId: joined.localChannelId,
          role: "REMOTE_PROJECTION",
          remoteChannelId: homeChannel.id,
        }),
      ]);

      const homeLinksRes = await home.app.request("http://localhost/api/federation/channels", {
        headers: { cookie: homeCookie },
      });
      const homeLinks = (await homeLinksRes.json()) as Array<{
        localChannelId: string;
        subscriberCount?: number;
      }>;
      expect(homeLinks[0]).toEqual(
        expect.objectContaining({ localChannelId: homeChannel.id, subscriberCount: 1 }),
      );
      const peerParticipantsRes = await peer.app.request(
        `http://localhost/api/channels/${encodeURIComponent(joined.localChannelId)}/participants`,
        { headers: { cookie: peerCookie } },
      );
      expect(peerParticipantsRes.status).toBe(200);
      expect(await peerParticipantsRes.json()).toEqual([
        { subscriberType: "HUMAN", subscriberId: "admin" },
      ]);
      const peerChannelsRes = await peer.app.request("http://localhost/api/channels", {
        headers: { cookie: peerCookie },
      });
      const peerChannels = (await peerChannelsRes.json()) as Array<{
        id: string;
        participants?: Array<{ subscriberType: string; subscriberId: string }>;
      }>;
      expect(peerChannels.find((channel) => channel.id === joined.localChannelId)?.participants).toEqual([
        { subscriberType: "HUMAN", subscriberId: "admin" },
      ]);
      expect(
        peerDb
          .prepare("SELECT COUNT(*) count FROM channel_subscriptions WHERE channel_id = ?")
          .get(joined.localChannelId),
      ).toEqual({ count: 0 });
    } finally {
      globalThis.fetch = originalFetch;
      rmSync(homeDir, { recursive: true, force: true });
      rmSync(peerDir, { recursive: true, force: true });
    }
  });

  it("drains multiple pages when syncing a busy federated projection", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "orgops-api-home-"));
    const projectionDir = mkdtempSync(join(tmpdir(), "orgops-api-projection-"));
    const homeDb = openDb(":memory:");
    const projectionDb = openDb(":memory:");
    const home = createApp({
      db: homeDb,
      dataDir: homeDir,
      adminUser: "admin",
      adminPass: "admin",
    });
    const projection = createApp({
      db: projectionDb,
      dataDir: projectionDir,
      adminUser: "admin",
      adminPass: "admin",
    });
    const homeLoginRes = await home.app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    const projectionLoginRes = await projection.app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    const homeCookie = homeLoginRes.headers.get("set-cookie") ?? "";
    const projectionCookie = projectionLoginRes.headers.get("set-cookie") ?? "";

    const homePeerRes = await home.app.request("http://localhost/api/federation/instances", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: homeCookie },
      body: JSON.stringify({ name: "projection", baseUrl: "http://projection.test" }),
    });
    const homePeer = (await homePeerRes.json()) as { id: string; inboundToken: string };
    const projectionPeerRes = await projection.app.request(
      "http://localhost/api/federation/instances",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: projectionCookie },
        body: JSON.stringify({
          name: "home",
          baseUrl: "http://home.test",
          outboundToken: homePeer.inboundToken,
        }),
      },
    );
    const projectionPeer = (await projectionPeerRes.json()) as { id: string };

    const homeChannelRes = await home.app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: homeCookie },
      body: JSON.stringify({ name: "busy-home" }),
    });
    const homeChannel = (await homeChannelRes.json()) as { id: string };
    expect((await home.app.request(`/api/federation/instances/${homePeer.id}`,{method:'PATCH',headers:{'content-type':'application/json',cookie:homeCookie},body:JSON.stringify({metadata:{allowedChannelIds:[homeChannel.id]}})})).status).toBe(200);
    await home.app.request("http://localhost/api/federation/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: homeCookie },
      body: JSON.stringify({ role: "LOCAL_HOME", localChannelId: homeChannel.id }),
    });

    const insertHomeEvent = homeDb.prepare(
      "INSERT INTO events (id, type, payload_json, source, channel_id, created_at, status) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    for (let index = 0; index < 650; index += 1) {
      insertHomeEvent.run(
        randomUUID(),
        "message.created",
        JSON.stringify({ text: `event-${index}` }),
        "human:admin",
        homeChannel.id,
        1000 + index,
        "DELIVERED",
      );
    }

    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (url.hostname === "home.test") {
        const headers: Record<string, string> = {};
        new Headers(init?.headers).forEach((value, key) => {
          headers[key] = value;
        });
        return home.app.request(`http://localhost${url.pathname}${url.search}`, {
          ...(init as any),
          headers,
        });
      }
      return originalFetch(input as any, init);
    }) as typeof fetch;

    try {
      const projectionLinkRes = await projection.app.request(
        "http://localhost/api/federation/channels",
        {
          method: "POST",
          headers: { "content-type": "application/json", cookie: projectionCookie },
          body: JSON.stringify({
            role: "REMOTE_PROJECTION",
            homeInstanceId: projectionPeer.id,
            remoteChannelId: homeChannel.id,
            localName: "busy-home-projection",
          }),
        },
      );
      expect(projectionLinkRes.status).toBe(201);
      const projectionLink = (await projectionLinkRes.json()) as { localChannelId: string };
      const syncRes = await projection.app.request(
        `http://localhost/api/federation/channels/${encodeURIComponent(
          projectionLink.localChannelId,
        )}/sync`,
        { method: "POST", headers: { cookie: projectionCookie } },
      );
      expect(syncRes.status).toBe(200);
      expect(await syncRes.json()).toMatchObject({ fetched: 650, inserted: 650 });

      const projectedEventsRes = await projection.app.request(
        `http://localhost/api/events?channelId=${encodeURIComponent(
          projectionLink.localChannelId,
        )}&all=1&order=asc`,
        { headers: { cookie: projectionCookie } },
      );
      const projectedEvents = (await projectedEventsRes.json()) as Array<{
        payload?: { text?: string };
      }>;
      expect(projectedEvents).toHaveLength(650);
      expect(projectedEvents.at(-1)?.payload?.text).toBe("event-649");
    } finally {
      globalThis.fetch = originalFetch;
      rmSync(homeDir, { recursive: true, force: true });
      rmSync(projectionDir, { recursive: true, force: true });
    }
  });

  it("allows hosting and copying a federation join URL repeatedly", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const { app } = createApp({
      db: openDb(":memory:"),
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    const cookie = loginRes.headers.get("set-cookie") ?? "";
    const channelRes = await app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "repeat-host" }),
    });
    const channel = (await channelRes.json()) as { id: string };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const hostRes = await app.request("http://localhost/api/federation/channels", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ role: "LOCAL_HOME", localChannelId: channel.id }),
      });
      expect(hostRes.status).toBe(201);

      const joinLinkRes = await app.request(
        `http://localhost/api/federation/channels/${encodeURIComponent(channel.id)}/join-link`,
        {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ peerName: "repeat-peer" }),
        },
      );
      expect(joinLinkRes.status).toBe(200);
      const body = (await joinLinkRes.json()) as { joinUrl?: string; peerName?: string };
      expect(body.joinUrl).toContain("/federation/join");
      expect(body.peerName).toBeTruthy();
    }

    const linksRes = await app.request("http://localhost/api/federation/channels", {
      headers: { cookie },
    });
    const links = (await linksRes.json()) as Array<{ localChannelId: string; role: string }>;
    expect(links).toEqual([
      expect.objectContaining({ localChannelId: channel.id, role: "LOCAL_HOME" }),
    ]);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("treats joining the same federation URL as idempotent", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "orgops-api-home-"));
    const peerDir = mkdtempSync(join(tmpdir(), "orgops-api-peer-"));
    const home = createApp({
      db: openDb(":memory:"),
      dataDir: homeDir,
      adminUser: "admin",
      adminPass: "admin",
    });
    const peer = createApp({
      db: openDb(":memory:"),
      dataDir: peerDir,
      adminUser: "admin",
      adminPass: "admin",
    });
    const homeLogin = await home.app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    const peerLogin = await peer.app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    const homeCookie = homeLogin.headers.get("set-cookie") ?? "";
    const peerCookie = peerLogin.headers.get("set-cookie") ?? "";
    const homeChannelRes = await home.app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: homeCookie },
      body: JSON.stringify({ name: "idempotent-home" }),
    });
    const homeChannel = (await homeChannelRes.json()) as { id: string };
    await home.app.request("http://localhost/api/federation/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: homeCookie },
      body: JSON.stringify({ role: "LOCAL_HOME", localChannelId: homeChannel.id }),
    });
    const joinLinkRes = await home.app.request(
      `http://localhost/api/federation/channels/${encodeURIComponent(homeChannel.id)}/join-link`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: homeCookie,
          "x-forwarded-proto": "http",
          "x-forwarded-host": "home.test",
        },
        body: JSON.stringify({}),
      },
    );
    const joinLink = (await joinLinkRes.json()) as { joinUrl: string };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (url.hostname === "home.test") {
        const headers: Record<string, string> = {};
        new Headers(init?.headers).forEach((value, key) => {
          headers[key] = value;
        });
        return home.app.request(`http://localhost${url.pathname}${url.search}`, {
          ...(init as any),
          headers,
        });
      }
      return originalFetch(input as any, init);
    }) as typeof fetch;
    try {
      const firstJoinRes = await peer.app.request("http://localhost/api/federation/join", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: peerCookie },
        body: JSON.stringify({
          joinUrl: joinLink.joinUrl,
          peerBaseUrl: "http://peer.test",
          localName: "same-home",
        }),
      });
      expect(firstJoinRes.status).toBe(201);
      const firstJoin = (await firstJoinRes.json()) as { localChannelId: string };

      const secondJoinRes = await peer.app.request("http://localhost/api/federation/join", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: peerCookie },
        body: JSON.stringify({
          joinUrl: joinLink.joinUrl,
          peerBaseUrl: "http://peer.test",
          localName: "same-home",
        }),
      });
      expect(secondJoinRes.status).toBe(200);
      const secondJoin = (await secondJoinRes.json()) as {
        localChannelId: string;
        alreadyJoined?: boolean;
      };
      expect(secondJoin).toEqual(
        expect.objectContaining({
          localChannelId: firstJoin.localChannelId,
          alreadyJoined: true,
        }),
      );
    } finally {
      globalThis.fetch = originalFetch;
      rmSync(homeDir, { recursive: true, force: true });
      rmSync(peerDir, { recursive: true, force: true });
    }
  });

  it("rejects joining a federation URL created by the same instance", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const { app } = createApp({
      db: openDb(":memory:"),
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
    });
    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    const cookie = loginRes.headers.get("set-cookie") ?? "";
    const channelRes = await app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "self-join-home" }),
    });
    const channel = (await channelRes.json()) as { id: string };
    await app.request("http://localhost/api/federation/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ role: "LOCAL_HOME", localChannelId: channel.id }),
    });
    const joinLinkRes = await app.request(
      `http://localhost/api/federation/channels/${encodeURIComponent(channel.id)}/join-link`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({}),
      },
    );
    const joinLink = (await joinLinkRes.json()) as { joinUrl: string };

    const selfJoinRes = await app.request("http://localhost/api/federation/join", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        joinUrl: joinLink.joinUrl,
        peerBaseUrl: "http://localhost",
        localName: "self-join-projection",
      }),
    });
    expect(selfJoinRes.status).toBe(400);
    const body = (await selfJoinRes.json()) as { error?: string };
    expect(body.error).toBe("Cannot join a federation URL created by this instance");

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("allows a private channel owner to copy a federation join URL without participant membership", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
    });
    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    const cookie = loginRes.headers.get("set-cookie") ?? "";
    const channelRes = await app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "owner-only-home", visibility: "PRIVATE" }),
    });
    const channel = (await channelRes.json()) as { id: string };
    db.prepare(
      "DELETE FROM channel_subscriptions WHERE channel_id = ? AND subscriber_type = 'HUMAN' AND subscriber_id = 'admin'",
    ).run(channel.id);

    const hostRes = await app.request("http://localhost/api/federation/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ role: "LOCAL_HOME", localChannelId: channel.id }),
    });
    expect(hostRes.status).toBe(201);
    const joinLinkRes = await app.request(
      `http://localhost/api/federation/channels/${encodeURIComponent(channel.id)}/join-link`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({}),
      },
    );
    expect(joinLinkRes.status).toBe(200);
    const body = (await joinLinkRes.json()) as { joinUrl?: string };
    expect(body.joinUrl).toContain("/federation/join");

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("cleans up federation links, projections, pending join URLs, and peers", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
    });
    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const homeChannelRes = await app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "cleanup-home" }),
    });
    const homeChannel = (await homeChannelRes.json()) as { id: string };
    await app.request("http://localhost/api/federation/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ role: "LOCAL_HOME", localChannelId: homeChannel.id }),
    });
    for (let index = 0; index < 2; index += 1) {
      const joinLinkRes = await app.request(
        `http://localhost/api/federation/channels/${encodeURIComponent(homeChannel.id)}/join-link`,
        {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({}),
        },
      );
      expect(joinLinkRes.status).toBe(200);
    }
    expect(
      db.prepare("SELECT COUNT(*) count FROM federation_instances WHERE base_url = ''").get(),
    ).toEqual({ count: 2 });
    const clearRes = await app.request(
      `http://localhost/api/federation/join-links?channelId=${encodeURIComponent(homeChannel.id)}`,
      { method: "DELETE", headers: { cookie } },
    );
    expect(clearRes.status).toBe(200);
    expect(await clearRes.json()).toEqual({ ok: true, deletedCount: 2 });

    const stopSharingRes = await app.request(
      `http://localhost/api/federation/channels/${encodeURIComponent(homeChannel.id)}`,
      { method: "DELETE", headers: { cookie } },
    );
    expect(stopSharingRes.status).toBe(200);
    expect(
      db.prepare("SELECT COUNT(*) count FROM federation_channels WHERE local_channel_id = ?")
        .get(homeChannel.id),
    ).toEqual({ count: 0 });

    const peerRes = await app.request("http://localhost/api/federation/instances", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "cleanup-peer", baseUrl: "http://peer.cleanup" }),
    });
    const peer = (await peerRes.json()) as { id: string };
    const projectionRes = await app.request("http://localhost/api/federation/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        role: "REMOTE_PROJECTION",
        homeInstanceId: peer.id,
        remoteChannelId: "remote-cleanup",
        localName: "cleanup-projection",
      }),
    });
    const projection = (await projectionRes.json()) as { localChannelId: string };
    const deleteProjectionRes = await app.request(
      `http://localhost/api/federation/channels/${encodeURIComponent(
        projection.localChannelId,
      )}?deleteLocalChannel=1`,
      { method: "DELETE", headers: { cookie } },
    );
    expect(deleteProjectionRes.status).toBe(200);
    expect(
      db.prepare("SELECT COUNT(*) count FROM channels WHERE id = ?").get(projection.localChannelId),
    ).toEqual({ count: 0 });

    const deletePeerRes = await app.request(
      `http://localhost/api/federation/instances/${encodeURIComponent(peer.id)}`,
      { method: "DELETE", headers: { cookie } },
    );
    expect(deletePeerRes.status).toBe(200);
    expect(
      db.prepare("SELECT COUNT(*) count FROM federation_instances WHERE id = ?").get(peer.id),
    ).toEqual({ count: 0 });

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("persists wrapped agent configuration as editable JSON", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "wrapped-agent",
        mode: "WRAPPED",
        modelId: "wrapped:none",
        memoryContextMode: "PER_CHANNEL_CROSS_CHANNEL",
        allowOutsideWorkspace: true,
        workspacePath: ".orgops-data/workspaces/wrapped-agent",
        wrappedConfig: {
          kind: "openclaw",
          runtime: { command: "openclaw agent --local --json" },
        },
      }),
    });
    expect(createRes.status).toBe(201);

    const getRes = await app.request("http://localhost/api/agents/wrapped-agent", {
      headers: { cookie },
    });
    expect(getRes.status).toBe(200);
    const body = (await getRes.json()) as {
      mode?: string;
      memoryContextMode?: string;
      allowOutsideWorkspace?: boolean;
      wrappedConfig?: { kind?: string; runtime?: { command?: string } };
    };
    expect(body.mode).toBe("WRAPPED");
    expect(body.memoryContextMode).toBe("OFF");
    expect(body.allowOutsideWorkspace).toBe(false);
    expect(body.wrappedConfig?.kind).toBe("openclaw");

    const patchRes = await app.request("http://localhost/api/agents/wrapped-agent", {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        memoryContextMode: "FULL_CHANNEL_EVENTS",
        allowOutsideWorkspace: true,
        wrappedConfig: JSON.stringify({
          kind: "custom",
          runtime: { command: "node ./agent.js" },
        }),
      }),
    });
    expect(patchRes.status).toBe(200);

    const updatedRes = await app.request("http://localhost/api/agents/wrapped-agent", {
      headers: { cookie },
    });
    const updated = (await updatedRes.json()) as {
      memoryContextMode?: string;
      allowOutsideWorkspace?: boolean;
      wrappedConfig?: { kind?: string; runtime?: { command?: string } };
    };
    expect(updated.memoryContextMode).toBe("OFF");
    expect(updated.allowOutsideWorkspace).toBe(false);
    expect(updated.wrappedConfig?.kind).toBe("custom");
    expect(updated.wrappedConfig?.runtime?.command).toBe("node ./agent.js");

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("de-registers runner and clears assigned agents", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const registerRes = await app.request("http://localhost/api/runners/register", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-orgops-runner-token": "test-token",
      },
      body: JSON.stringify({
        displayName: "runner-to-delete",
      }),
    });
    expect(registerRes.status).toBe(201);
    const registerBody = (await registerRes.json()) as {
      runner?: { id?: string };
    };
    const runnerId = registerBody.runner?.id ?? "";
    expect(runnerId.length).toBeGreaterThan(0);

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createAssignedRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "runner-bound-agent",
        modelId: "openai:gpt-4o-mini",
        workspacePath: ".orgops-data/workspaces/runner-bound-agent",
        assignedRunnerId: runnerId,
      }),
    });
    expect(createAssignedRes.status).toBe(201);

    const deregisterRes = await app.request(
      `http://localhost/api/runners/${encodeURIComponent(runnerId)}`,
      {
        method: "DELETE",
        headers: { cookie },
      },
    );
    expect(deregisterRes.status).toBe(200);
    const deregisterBody = (await deregisterRes.json()) as {
      ok?: boolean;
      unassignedAgents?: string[];
    };
    expect(deregisterBody.ok).toBe(true);
    expect(deregisterBody.unassignedAgents ?? []).toContain("runner-bound-agent");

    const runnersListRes = await app.request("http://localhost/api/runners", {
      headers: { cookie },
    });
    expect(runnersListRes.status).toBe(200);
    const runnersList = (await runnersListRes.json()) as Array<{ id: string }>;
    expect(runnersList.map((runner) => runner.id)).not.toContain(runnerId);

    const agentRes = await app.request("http://localhost/api/agents/runner-bound-agent", {
      headers: { cookie },
    });
    expect(agentRes.status).toBe(200);
    const agentBody = (await agentRes.json()) as { assignedRunnerId?: string | null };
    expect(agentBody.assignedRunnerId ?? null).toBeNull();

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("renames runners from admin endpoint", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const registerRes = await app.request("http://localhost/api/runners/register", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-orgops-runner-token": "test-token",
      },
      body: JSON.stringify({
        displayName: "runner-old-name",
      }),
    });
    expect(registerRes.status).toBe(201);
    const registerBody = (await registerRes.json()) as {
      runner?: { id?: string };
    };
    const runnerId = registerBody.runner?.id ?? "";
    expect(runnerId.length).toBeGreaterThan(0);

    const runnerRenameRes = await app.request(
      `http://localhost/api/runners/${encodeURIComponent(runnerId)}`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "x-orgops-runner-token": "test-token",
        },
        body: JSON.stringify({ displayName: "runner-new-name" }),
      },
    );
    expect(runnerRenameRes.status).toBe(401);

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const invalidRenameRes = await app.request(
      `http://localhost/api/runners/${encodeURIComponent(runnerId)}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ displayName: "   " }),
      },
    );
    expect(invalidRenameRes.status).toBe(400);

    const renameRes = await app.request(
      `http://localhost/api/runners/${encodeURIComponent(runnerId)}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ displayName: "runner-new-name" }),
      },
    );
    expect(renameRes.status).toBe(200);
    const renameBody = (await renameRes.json()) as {
      runner?: { id?: string; displayName?: string };
    };
    expect(renameBody.runner?.id).toBe(runnerId);
    expect(renameBody.runner?.displayName).toBe("runner-new-name");

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("returns runner setup token only for authenticated humans", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const runnerAccessRes = await app.request("http://localhost/api/runners/setup-config", {
      headers: { "x-orgops-runner-token": "test-token" },
    });
    expect(runnerAccessRes.status).toBe(401);

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const humanAccessRes = await app.request("http://localhost/api/runners/setup-config", {
      headers: { cookie },
    });
    expect(humanAccessRes.status).toBe(200);
    const body = (await humanAccessRes.json()) as {
      runnerToken?: string;
      runnerApiUrl?: string;
    };
    expect(body.runnerToken).toBe("test-token");
    expect(body.runnerApiUrl).toBe("http://localhost:8787");

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("stores and updates agent soul contents in database", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createAgentRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "soul-agent",
        modelId: "openai:gpt-4o-mini",
        workspacePath: ".orgops-data/workspaces/soul-agent",
        allowOutsideWorkspace: true,
        soulContents: "initial soul",
      }),
    });
    expect(createAgentRes.status).toBe(201);

    const patchRes = await app.request(
      "http://localhost/api/agents/soul-agent",
      {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          soulContents: "updated soul from db",
          allowOutsideWorkspace: false,
        }),
      },
    );
    expect(patchRes.status).toBe(200);

    const getRes = await app.request("http://localhost/api/agents/soul-agent", {
      headers: { cookie },
    });
    expect(getRes.status).toBe(200);
    const agent = (await getRes.json()) as {
      soulContents?: string;
      allowOutsideWorkspace?: boolean;
    };
    expect(agent.soulContents).toBe("updated soul from db");
    expect(agent.allowOutsideWorkspace).toBe(false);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("rejects agent rename attempts via patch", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createAgentRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "rename-disabled-agent",
        modelId: "openai:gpt-4o-mini",
        workspacePath: ".orgops-data/workspaces/rename-disabled-agent",
      }),
    });
    expect(createAgentRes.status).toBe(201);

    const renameRes = await app.request("http://localhost/api/agents/rename-disabled-agent", {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "new-name" }),
    });
    expect(renameRes.status).toBe(400);

    const oldAgentRes = await app.request("http://localhost/api/agents/rename-disabled-agent", {
      headers: { cookie },
    });
    expect(oldAgentRes.status).toBe(200);
    const renamedRes = await app.request("http://localhost/api/agents/new-name", {
      headers: { cookie },
    });
    expect(renamedRes.status).toBe(404);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("persists always-preloaded skills as a subset of enabled skills", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createAgentRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "skills-agent",
        modelId: "openai:gpt-4o-mini",
        workspacePath: ".orgops-data/workspaces/skills-agent",
        enabledSkills: ["slack"],
        alwaysPreloadedSkills: ["slack", "secrets"],
      }),
    });
    expect(createAgentRes.status).toBe(201);

    const getAgentRes = await app.request(
      "http://localhost/api/agents/skills-agent",
      {
        headers: { cookie },
      },
    );
    expect(getAgentRes.status).toBe(200);
    const createdAgent = (await getAgentRes.json()) as {
      enabledSkills?: string[];
      alwaysPreloadedSkills?: string[];
    };
    expect(createdAgent.enabledSkills).toEqual(["slack"]);
    expect(createdAgent.alwaysPreloadedSkills).toEqual(["slack"]);

    const patchRes = await app.request(
      "http://localhost/api/agents/skills-agent",
      {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          enabledSkills: ["secrets"],
          alwaysPreloadedSkills: ["slack", "secrets"],
        }),
      },
    );
    expect(patchRes.status).toBe(200);

    const patchedRes = await app.request(
      "http://localhost/api/agents/skills-agent",
      {
        headers: { cookie },
      },
    );
    expect(patchedRes.status).toBe(200);
    const patchedAgent = (await patchedRes.json()) as {
      enabledSkills?: string[];
      alwaysPreloadedSkills?: string[];
    };
    expect(patchedAgent.enabledSkills).toEqual(["secrets"]);
    expect(patchedAgent.alwaysPreloadedSkills).toEqual(["secrets"]);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("deletes agents and directly related state", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const orm = createDrizzleDb(db);
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createAgentRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "delete-agent",
        modelId: "openai:gpt-4o-mini",
        workspacePath: ".orgops-data/workspaces/delete-agent",
      }),
    });
    expect(createAgentRes.status).toBe(201);

    const now = Date.now();
    const channelId = randomUUID();
    const eventId = randomUUID();
    const processId = randomUUID();
    const conversationId = randomUUID();
    orm
      .insert(schema.channels)
      .values({
        id: channelId,
        name: "delete-agent-channel",
        description: null,
        metadata_json: null,
        visibility: "PUBLIC",
        owner_human_id: null,
        kind: "GROUP",
        direct_participant_key: null,
        created_at: now,
      })
      .run();
    orm
      .insert(schema.channelSubscriptions)
      .values({
        channel_id: channelId,
        subscriber_type: "AGENT",
        subscriber_id: "delete-agent",
      })
      .run();
    orm
      .insert(schema.events)
      .values({
        id: eventId,
        type: "message.created",
        payload_json: "{}",
        source: "human:admin",
        channel_id: channelId,
        parent_event_id: null,
        deliver_at: null,
        status: "DELIVERED",
        idempotency_key: null,
        created_at: now,
        fail_count: 0,
        last_error: null,
      })
      .run();
    orm
      .insert(schema.eventReceipts)
      .values({
        event_id: eventId,
        agent_name: "delete-agent",
        status: "DELIVERED",
        delivered_at: now,
      })
      .run();
    orm
      .insert(schema.processes)
      .values({
        id: processId,
        agent_name: "delete-agent",
        channel_id: channelId,
        cmd: "echo ok",
        cwd: dataDir,
        pid: null,
        execution_mode: "SYNC",
        state: "EXITED",
        exit_code: 0,
        started_at: now,
        ended_at: now,
      })
      .run();
    orm
      .insert(schema.processOutput)
      .values({
        id: randomUUID(),
        process_id: processId,
        seq: 0,
        stream: "STDOUT",
        text: "ok",
        ts: now,
      })
      .run();
    orm
      .insert(schema.channelMemoryRecent)
      .values({
        agent_name: "delete-agent",
        channel_id: channelId,
        summary_text: "recent",
        window_start_at: now,
        last_processed_at: now,
        last_processed_event_id: eventId,
        version: 1,
        created_at: now,
        updated_at: now,
      })
      .run();
    orm
      .insert(schema.channelMemoryFull)
      .values({
        agent_name: "delete-agent",
        channel_id: channelId,
        summary_text: "full",
        last_processed_at: now,
        last_processed_event_id: eventId,
        version: 1,
        created_at: now,
        updated_at: now,
      })
      .run();
    orm
      .insert(schema.crossChannelMemoryRecent)
      .values({
        agent_name: "delete-agent",
        summary_text: "cross recent",
        window_start_at: now,
        last_processed_at: now,
        last_processed_event_id: eventId,
        version: 1,
        created_at: now,
        updated_at: now,
      })
      .run();
    orm
      .insert(schema.crossChannelMemoryFull)
      .values({
        agent_name: "delete-agent",
        summary_text: "cross full",
        last_processed_at: now,
        last_processed_event_id: eventId,
        version: 1,
        created_at: now,
        updated_at: now,
      })
      .run();
    orm
      .insert(schema.conversations)
      .values({
        id: conversationId,
        kind: "HUMAN_AGENT_DM",
        human_id: "admin",
        agent_name: "delete-agent",
        channel_id: channelId,
        title: null,
        created_at: now,
      })
      .run();
    orm
      .insert(schema.threads)
      .values({
        id: randomUUID(),
        conversation_id: conversationId,
        title: null,
        created_at: now,
      })
      .run();

    const deleteRes = await app.request("http://localhost/api/agents/delete-agent", {
      method: "DELETE",
      headers: { cookie },
    });
    expect(deleteRes.status).toBe(200);
    const deleteBody = (await deleteRes.json()) as {
      ok?: boolean;
      removedProcessCount?: number;
    };
    expect(deleteBody.ok).toBe(true);
    expect(deleteBody.removedProcessCount).toBe(1);

    const getDeletedRes = await app.request("http://localhost/api/agents/delete-agent", {
      headers: { cookie },
    });
    expect(getDeletedRes.status).toBe(404);
    expect(orm.select().from(schema.events).where(eq(schema.events.id, eventId)).all()).toHaveLength(1);
    expect(
      orm.select().from(schema.eventReceipts).where(eq(schema.eventReceipts.agent_name, "delete-agent")).all(),
    ).toHaveLength(0);
    expect(
      orm
        .select()
        .from(schema.channelSubscriptions)
        .where(eq(schema.channelSubscriptions.subscriber_id, "delete-agent"))
        .all(),
    ).toHaveLength(0);
    expect(orm.select().from(schema.processes).where(eq(schema.processes.agent_name, "delete-agent")).all()).toHaveLength(0);
    expect(orm.select().from(schema.processOutput).where(eq(schema.processOutput.process_id, processId)).all()).toHaveLength(0);
    expect(
      orm.select().from(schema.channelMemoryRecent).where(eq(schema.channelMemoryRecent.agent_name, "delete-agent")).all(),
    ).toHaveLength(0);
    expect(
      orm.select().from(schema.channelMemoryFull).where(eq(schema.channelMemoryFull.agent_name, "delete-agent")).all(),
    ).toHaveLength(0);
    expect(
      orm
        .select()
        .from(schema.crossChannelMemoryRecent)
        .where(eq(schema.crossChannelMemoryRecent.agent_name, "delete-agent"))
        .all(),
    ).toHaveLength(0);
    expect(
      orm
        .select()
        .from(schema.crossChannelMemoryFull)
        .where(eq(schema.crossChannelMemoryFull.agent_name, "delete-agent"))
        .all(),
    ).toHaveLength(0);
    expect(
      orm.select().from(schema.conversations).where(eq(schema.conversations.agent_name, "delete-agent")).all(),
    ).toHaveLength(0);
    expect(
      orm.select().from(schema.threads).where(eq(schema.threads.conversation_id, conversationId)).all(),
    ).toHaveLength(0);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("supports per-agent LLM timeout and classic max model steps overrides", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createAgentRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "tuned-agent",
        modelId: "openai:gpt-4o-mini",
        workspacePath: ".orgops-data/workspaces/tuned-agent",
        llmCallTimeoutMs: 180000,
        classicMaxModelSteps: 250,
        openaiCompatibleReasoningEffort: "low",
        memoryContextMode: "FULL_CHANNEL_EVENTS",
      }),
    });
    expect(createAgentRes.status).toBe(201);

    const getCreatedRes = await app.request(
      "http://localhost/api/agents/tuned-agent",
      {
        headers: { cookie },
      },
    );
    expect(getCreatedRes.status).toBe(200);
    const createdAgent = (await getCreatedRes.json()) as {
      llmCallTimeoutMs?: number | null;
      classicMaxModelSteps?: number | null;
      openaiCompatibleReasoningEffort?: string | null;
      memoryContextMode?: string;
    };
    expect(createdAgent.llmCallTimeoutMs).toBe(180000);
    expect(createdAgent.classicMaxModelSteps).toBe(250);
    expect(createdAgent.openaiCompatibleReasoningEffort).toBe("low");
    expect(createdAgent.memoryContextMode).toBe("FULL_CHANNEL_EVENTS");

    const patchRes = await app.request(
      "http://localhost/api/agents/tuned-agent",
      {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          llmCallTimeoutMs: null,
          classicMaxModelSteps: null,
          openaiCompatibleReasoningEffort: null,
          memoryContextMode: "OFF",
        }),
      },
    );
    expect(patchRes.status).toBe(200);

    const getPatchedRes = await app.request(
      "http://localhost/api/agents/tuned-agent",
      {
        headers: { cookie },
      },
    );
    expect(getPatchedRes.status).toBe(200);
    const patchedAgent = (await getPatchedRes.json()) as {
      llmCallTimeoutMs?: number | null;
      classicMaxModelSteps?: number | null;
      openaiCompatibleReasoningEffort?: string | null;
      memoryContextMode?: string;
    };
    expect(patchedAgent.llmCallTimeoutMs).toBeNull();
    expect(patchedAgent.classicMaxModelSteps).toBeNull();
    expect(patchedAgent.openaiCompatibleReasoningEffort).toBeNull();
    expect(patchedAgent.memoryContextMode).toBe("OFF");

    const invalidPatchRes = await app.request(
      "http://localhost/api/agents/tuned-agent",
      {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          llmCallTimeoutMs: 0,
        }),
      },
    );
    expect(invalidPatchRes.status).toBe(400);

    const invalidModePatchRes = await app.request(
      "http://localhost/api/agents/tuned-agent",
      {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          memoryContextMode: "SOMETHING_ELSE",
        }),
      },
    );
    expect(invalidModePatchRes.status).toBe(400);

    const invalidReasoningEffortRes = await app.request(
      "http://localhost/api/agents/tuned-agent",
      {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          openaiCompatibleReasoningEffort: "turbo",
        }),
      },
    );
    expect(invalidReasoningEffortRes.status).toBe(400);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("authenticates and creates events", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const meRes = await app.request("http://localhost/api/auth/me", {
      headers: { cookie },
    });
    expect(meRes.status).toBe(200);

    const eventRes = await app.request("http://localhost/api/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-orgops-runner-token": "test-token",
      },
      body: JSON.stringify({
        type: "message.created",
        payload: { text: "hello" },
        source: "test",
        channelId: "test-channel",
      }),
    });
    expect(eventRes.status).toBe(201);
    const firstEvent = (await eventRes.json()) as { id: string };

    const secondEventRes = await app.request("http://localhost/api/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-orgops-runner-token": "test-token",
      },
      body: JSON.stringify({
        type: "message.created",
        payload: { text: "hello again" },
        source: "test",
        channelId: "test-channel",
      }),
    });
    expect(secondEventRes.status).toBe(201);
    const secondEvent = (await secondEventRes.json()) as { id: string };

    const listRes = await app.request("http://localhost/api/events?limit=10", {
      headers: { "x-orgops-runner-token": "test-token" },
    });
    const list = await listRes.json();
    expect(Array.isArray(list)).toBe(true);

    const descListRes = await app.request(
      "http://localhost/api/events?limit=10&order=desc",
      {
        headers: { "x-orgops-runner-token": "test-token" },
      },
    );
    expect(descListRes.status).toBe(200);
    const descList = (await descListRes.json()) as Array<{ id: string }>;
    expect(descList[0]?.id).toBe(secondEvent.id);
    expect(descList[1]?.id).toBe(firstEvent.id);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("exports filtered events as a SQLite database", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const orm = createDrizzleDb(db);
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const now = Date.now();
    const channelId = randomUUID();
    orm
      .insert(schema.channels)
      .values({
        id: channelId,
        name: "event-export-channel",
        description: null,
        metadata_json: null,
        visibility: "PUBLIC",
        owner_human_id: null,
        kind: "GROUP",
        direct_participant_key: null,
        created_at: now,
      })
      .run();

    for (let index = 0; index < 1005; index += 1) {
      orm
        .insert(schema.events)
        .values({
          id: `export-event-${index}`,
          type: "message.created",
          payload_json: JSON.stringify({ index, text: `event ${index}` }),
          source: "human:admin",
          channel_id: channelId,
          parent_event_id: null,
          deliver_at: null,
          status: "DELIVERED",
          idempotency_key: null,
          created_at: now + index,
          fail_count: 0,
          last_error: null,
        })
        .run();
    }
    orm
      .insert(schema.events)
      .values({
        id: "excluded-audit-event",
        type: "audit.memory.updated",
        payload_json: JSON.stringify({ text: "exclude me" }),
        source: "system",
        channel_id: channelId,
        parent_event_id: null,
        deliver_at: null,
        status: "DELIVERED",
        idempotency_key: null,
        created_at: now + 2000,
        fail_count: 0,
        last_error: null,
      })
      .run();

    const exportRes = await app.request(
      `http://localhost/api/events/export.sqlite?channelId=${encodeURIComponent(channelId)}&excludeTypePrefix=audit.memory.&order=asc`,
      { headers: { cookie } },
    );
    expect(exportRes.status).toBe(200);
    expect(exportRes.headers.get("content-type")).toContain("application/vnd.sqlite3");
    expect(exportRes.headers.get("content-disposition")).toContain(
      "attachment; filename=\"orgops-events-",
    );

    const exportDir = mkdtempSync(join(tmpdir(), "orgops-events-export-test-"));
    const exportPath = join(exportDir, "events.sqlite");
    writeFileSync(exportPath, Buffer.from(await exportRes.arrayBuffer()));
    const exportDb = openDb(exportPath);
    try {
      const count = exportDb
        .prepare("SELECT COUNT(*) AS count FROM events")
        .get() as { count: number };
      expect(count.count).toBe(1005);

      const excluded = exportDb
        .prepare("SELECT COUNT(*) AS count FROM events WHERE type LIKE 'audit.memory.%'")
        .get() as { count: number };
      expect(excluded.count).toBe(0);

      const channel = exportDb
        .prepare("SELECT name, kind FROM channels WHERE id = ?")
        .get(channelId) as { name: string; kind: string } | undefined;
      expect(channel).toEqual({ name: "event-export-channel", kind: "GROUP" });

      const metadataRows = exportDb
        .prepare("SELECT key, value FROM export_metadata")
        .all() as Array<{ key: string; value: string }>;
      const metadata = Object.fromEntries(
        metadataRows.map((row) => [row.key, row.value]),
      );
      expect(metadata.schema_version).toBe("orgops.event-export.sqlite.v1");
      expect(metadata.event_count).toBe("1005");
      expect(JSON.parse(metadata.filters_json)).toMatchObject({
        channelId,
        excludeTypePrefixes: ["audit.memory."],
        order: "asc",
      });

      const typeCount = exportDb
        .prepare("SELECT count FROM event_type_counts WHERE type = ?")
        .get("message.created") as { count: number } | undefined;
      expect(typeCount?.count).toBe(1005);

      const firstEvent = exportDb
        .prepare("SELECT id, payload_json FROM events ORDER BY created_at ASC LIMIT 1")
        .get() as { id: string; payload_json: string };
      expect(firstEvent.id).toBe("export-event-0");
      expect(JSON.parse(firstEvent.payload_json)).toEqual({
        index: 0,
        text: "event 0",
      });
    } finally {
      exportDb.close();
      rmSync(exportDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("returns schema validation errors for invalid event emit", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const invalidEventRes = await app.request("http://localhost/api/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-orgops-runner-token": "test-token",
      },
      body: JSON.stringify({
        type: "message.created",
        payload: { text: "" },
        source: "agent:tester",
        channelId: "chan-1",
      }),
    });
    expect(invalidEventRes.status).toBe(400);
    const invalidBody = (await invalidEventRes.json()) as {
      error?: string;
      validation?: { ok: boolean; issues?: Array<{ message?: string }> };
    };
    expect(invalidBody.error).toBe("Event payload validation failed");
    expect(invalidBody.validation?.ok).toBe(false);
    expect((invalidBody.validation?.issues ?? []).length).toBeGreaterThan(0);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("rejects scheduled triggers when target agent is not in channel participants", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createChannelRes = await app.request(
      "http://localhost/api/channels",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ name: "scheduled-membership-guard-channel" }),
      },
    );
    expect(createChannelRes.status).toBe(201);
    const channel = (await createChannelRes.json()) as { id: string };

    const invalidEventRes = await app.request("http://localhost/api/events", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        type: "agent.scheduled.trigger",
        payload: { text: "run later", targetAgentName: "worker-missing" },
        source: "system:scheduler",
        channelId: channel.id,
        deliverAt: Date.now() + 60_000,
      }),
    });
    expect(invalidEventRes.status).toBe(400);
    const invalidBody = (await invalidEventRes.json()) as { error?: string };
    expect(invalidBody.error).toContain("not an AGENT participant");

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("lists TypeScript event shape definitions from core and skills", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const eventTypesRes = await app.request(
      "http://localhost/api/event-types",
      {
        headers: { "x-orgops-runner-token": "test-token" },
      },
    );
    expect(eventTypesRes.status).toBe(200);
    const body = (await eventTypesRes.json()) as {
      eventTypes: Array<{ type: string; source: string }>;
    };
    expect(
      body.eventTypes.some((entry) => entry.type === "message.created"),
    ).toBe(true);
    expect(
      body.eventTypes.some(
        (entry) =>
          entry.type === "message.created" && entry.source === "skill:slack",
      ),
    ).toBe(true);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("loads skill event shapes from an explicit project root", async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "orgops-project-"));
    const skillDir = join(projectRoot, "skills", "fixture");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: fixture\ndescription: Test fixture skill\n---\n",
    );
    writeFileSync(
      join(skillDir, "event-shapes.ts"),
      "export const eventShapes = [{ type: 'fixture.created', description: 'Fixture event' }];\n",
    );

    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      projectRoot,
      runnerToken: "test-token",
    });

    const eventTypesRes = await app.request("http://localhost/api/event-types", {
      headers: { "x-orgops-runner-token": "test-token" },
    });
    expect(eventTypesRes.status).toBe(200);
    const body = (await eventTypesRes.json()) as {
      eventTypes: Array<{ type: string; source: string }>;
    };
    expect(body.eventTypes).toContainEqual(
      expect.objectContaining({
        type: "fixture.created",
        source: "skill:fixture",
      }),
    );

    rmSync(dataDir, { recursive: true, force: true });
    rmSync(projectRoot, { recursive: true, force: true });
  });

  it("invites humans with temporary passwords and enforces first-login reset", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const adminLoginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(adminLoginRes.status).toBe(200);
    const adminCookie = adminLoginRes.headers.get("set-cookie") ?? "";

    const inviteRes = await app.request("http://localhost/api/humans/invite", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ username: "alice" }),
    });
    expect(inviteRes.status).toBe(201);
    const inviteBody = (await inviteRes.json()) as {
      temporaryPassword: string;
    };
    expect(typeof inviteBody.temporaryPassword).toBe("string");
    expect(inviteBody.temporaryPassword.length).toBeGreaterThanOrEqual(8);

    const humanLoginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "alice",
        password: inviteBody.temporaryPassword,
      }),
    });
    expect(humanLoginRes.status).toBe(200);
    const humanLoginBody = (await humanLoginRes.json()) as {
      mustChangePassword?: boolean;
    };
    expect(humanLoginBody.mustChangePassword).toBe(true);
    let humanCookie = humanLoginRes.headers.get("set-cookie") ?? "";

    const blockedRes = await app.request("http://localhost/api/agents", {
      headers: { cookie: humanCookie },
    });
    expect(blockedRes.status).toBe(403);

    const profileRes = await app.request("http://localhost/api/auth/profile", {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: humanCookie },
      body: JSON.stringify({
        username: "alice",
        newPassword: "alice-password-123",
      }),
    });
    expect(profileRes.status).toBe(200);
    humanCookie = profileRes.headers.get("set-cookie") ?? humanCookie;

    const allowedRes = await app.request("http://localhost/api/agents", {
      headers: { cookie: humanCookie },
    });
    expect(allowedRes.status).toBe(200);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("invites humans into an existing channel", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const adminLoginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(adminLoginRes.status).toBe(200);
    const adminCookie = adminLoginRes.headers.get("set-cookie") ?? "";

    const createChannelRes = await app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({
        name: "invite-existing-channel",
        visibility: "PRIVATE",
      }),
    });
    expect(createChannelRes.status).toBe(201);
    const channel = (await createChannelRes.json()) as { id: string };

    const inviteRes = await app.request("http://localhost/api/humans/invite", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({
        username: "channel-alice",
        tempPassword: "alice-temp-pass",
        channelId: channel.id,
      }),
    });
    expect(inviteRes.status).toBe(201);
    const invite = (await inviteRes.json()) as {
      channel?: { id: string; created: boolean };
      temporaryPassword: string;
    };
    expect(invite.channel).toEqual({
      id: channel.id,
      name: "invite-existing-channel",
      created: false,
    });
    expect(invite.temporaryPassword).toBe("alice-temp-pass");

    const aliceLoginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "channel-alice",
        password: "alice-temp-pass",
      }),
    });
    expect(aliceLoginRes.status).toBe(200);
    let aliceCookie = aliceLoginRes.headers.get("set-cookie") ?? "";
    const profileRes = await app.request("http://localhost/api/auth/profile", {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: aliceCookie },
      body: JSON.stringify({
        username: "channel-alice",
        newPassword: "alice-password-123",
      }),
    });
    expect(profileRes.status).toBe(200);
    aliceCookie = profileRes.headers.get("set-cookie") ?? aliceCookie;

    const channelsRes = await app.request("http://localhost/api/channels", {
      headers: { cookie: aliceCookie },
    });
    expect(channelsRes.status).toBe(200);
    const channels = (await channelsRes.json()) as Array<{
      id: string;
      canPost?: boolean;
      participants?: Array<{ subscriberType: string; subscriberId: string }>;
    }>;
    const landed = channels.find((entry) => entry.id === channel.id);
    expect(landed?.canPost).toBe(true);
    expect(landed?.participants).toContainEqual({
      subscriberType: "HUMAN",
      subscriberId: "channel-alice",
    });

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("creates a channel with agent participants while inviting a human", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const adminLoginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(adminLoginRes.status).toBe(200);
    const adminCookie = adminLoginRes.headers.get("set-cookie") ?? "";
    await createProcessTestAgent(app, adminCookie, "invite-scout");
    await createProcessTestAgent(app, adminCookie, "invite-scribe");

    const inviteRes = await app.request("http://localhost/api/humans/invite", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({
        username: "channel-bob",
        tempPassword: "bob-temp-pass",
        channelName: "invite-new-channel",
        channelDescription: "Invite landing room",
        agentParticipants: ["invite-scout", "invite-scribe", "invite-scout"],
      }),
    });
    expect(inviteRes.status).toBe(201);
    const invite = (await inviteRes.json()) as {
      channel?: { id: string; name: string; created: boolean };
    };
    expect(invite.channel?.name).toBe("invite-new-channel");
    expect(invite.channel?.created).toBe(true);
    expect(typeof invite.channel?.id).toBe("string");

    const participantsRes = await app.request(
      `http://localhost/api/channels/${invite.channel?.id}/participants`,
      { headers: { cookie: adminCookie } },
    );
    expect(participantsRes.status).toBe(200);
    const participants = (await participantsRes.json()) as Array<{
      subscriberType: string;
      subscriberId: string;
    }>;
    expect(participants).toEqual([
      { subscriberType: "AGENT", subscriberId: "invite-scout" },
      { subscriberType: "AGENT", subscriberId: "invite-scribe" },
      { subscriberType: "HUMAN", subscriberId: "admin" },
      { subscriberType: "HUMAN", subscriberId: "channel-bob" },
    ]);

    const bobLoginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "channel-bob",
        password: "bob-temp-pass",
      }),
    });
    expect(bobLoginRes.status).toBe(200);
    let bobCookie = bobLoginRes.headers.get("set-cookie") ?? "";
    const profileRes = await app.request("http://localhost/api/auth/profile", {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: bobCookie },
      body: JSON.stringify({
        username: "channel-bob",
        newPassword: "bob-password-123",
      }),
    });
    expect(profileRes.status).toBe(200);
    bobCookie = profileRes.headers.get("set-cookie") ?? bobCookie;

    const bobChannelsRes = await app.request("http://localhost/api/channels", {
      headers: { cookie: bobCookie },
    });
    expect(bobChannelsRes.status).toBe(200);
    const bobChannels = (await bobChannelsRes.json()) as Array<{
      id: string;
      canPost?: boolean;
    }>;
    expect(
      bobChannels.find((entry) => entry.id === invite.channel?.id)?.canPost,
    ).toBe(true);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("resets an existing human to a new temporary password", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const adminLoginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(adminLoginRes.status).toBe(200);
    const adminCookie = adminLoginRes.headers.get("set-cookie") ?? "";

    const inviteRes = await app.request("http://localhost/api/humans/invite", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({
        username: "reset-target",
        tempPassword: "first-temp-pass",
      }),
    });
    expect(inviteRes.status).toBe(201);
    const invited = (await inviteRes.json()) as { id: string; temporaryPassword: string };
    expect(invited.temporaryPassword).toBe("first-temp-pass");

    const profileRes = await app.request("http://localhost/api/humans/reset-target/reset-temp-password", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ tempPassword: "second-temp-pass" }),
    });
    expect(profileRes.status).toBe(404);

    const resetRes = await app.request(
      `http://localhost/api/humans/${invited.id}/reset-temp-password`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: adminCookie },
        body: JSON.stringify({ tempPassword: "second-temp-pass" }),
      },
    );
    expect(resetRes.status).toBe(200);
    const resetBody = (await resetRes.json()) as {
      id: string;
      username: string;
      mustChangePassword: boolean;
      temporaryPassword: string;
    };
    expect(resetBody.id).toBe(invited.id);
    expect(resetBody.username).toBe("reset-target");
    expect(resetBody.mustChangePassword).toBe(true);
    expect(resetBody.temporaryPassword).toBe("second-temp-pass");

    const oldLoginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "reset-target", password: "first-temp-pass" }),
    });
    expect(oldLoginRes.status).toBe(401);

    const newLoginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "reset-target", password: "second-temp-pass" }),
    });
    expect(newLoginRes.status).toBe(200);
    const newLoginBody = (await newLoginRes.json()) as { mustChangePassword?: boolean };
    expect(newLoginBody.mustChangePassword).toBe(true);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("enforces explicit human roles for instance and role management", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const adminLoginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(adminLoginRes.status).toBe(200);
    const adminCookie = adminLoginRes.headers.get("set-cookie") ?? "";
    const meRes = await app.request("http://localhost/api/auth/me", {
      headers: { cookie: adminCookie },
    });
    expect(((await meRes.json()) as { humanRole?: string }).humanRole).toBe("OWNER");

    const adminInviteRes = await app.request("http://localhost/api/humans/invite", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ username: "manager", tempPassword: "manager-temp-pass" }),
    });
    expect(adminInviteRes.status).toBe(201);
    const manager = (await adminInviteRes.json()) as { id: string; temporaryPassword: string };
    const humansBeforeRole = await app.request("http://localhost/api/humans", {
      headers: { cookie: adminCookie },
    });
    expect(((await humansBeforeRole.json()) as Array<{ username: string; humanRole: string }>)
      .find((human) => human.username === "manager")?.humanRole).toBe("MEMBER");

    const memberPromoteSelf = await app.request(`http://localhost/api/humans/${manager.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: adminCookie.replace("orgops_session=", "not_session=") },
      body: JSON.stringify({ humanRole: "ADMIN" }),
    });
    expect(memberPromoteSelf.status).toBe(401);

    const promoteRes = await app.request(`http://localhost/api/humans/${manager.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ humanRole: "ADMIN" }),
    });
    expect(promoteRes.status).toBe(200);

    const managerLoginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "manager", password: manager.temporaryPassword }),
    });
    expect(managerLoginRes.status).toBe(200);
    let managerCookie = managerLoginRes.headers.get("set-cookie") ?? "";
    const managerProfile = await app.request("http://localhost/api/auth/profile", {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: managerCookie },
      body: JSON.stringify({ username: "manager", newPassword: "manager-password-1" }),
    });
    expect(managerProfile.status).toBe(200);
    managerCookie = managerProfile.headers.get("set-cookie") ?? managerCookie;

    const managerInviteRes = await app.request("http://localhost/api/humans/invite", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: managerCookie },
      body: JSON.stringify({ username: "member", tempPassword: "member-temp-pass" }),
    });
    expect(managerInviteRes.status).toBe(201);
    const member = (await managerInviteRes.json()) as { id: string };

    const adminRoleAttempt = await app.request(`http://localhost/api/humans/${member.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: managerCookie },
      body: JSON.stringify({ humanRole: "ADMIN" }),
    });
    expect(adminRoleAttempt.status).toBe(403);

    const demoteLastOwner = await app.request("http://localhost/api/auth/me", {
      headers: { cookie: adminCookie },
    });
    const ownerId = ((await demoteLastOwner.json()) as { id: string }).id;
    const demoteOwnerRes = await app.request(`http://localhost/api/humans/${ownerId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ humanRole: "ADMIN" }),
    });
    expect(demoteOwnerRes.status).toBe(400);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("updates agent runtime state on start and stop actions", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createAgentRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "agent-one",
        modelId: "openai:gpt-4o-mini",
        workspacePath: ".orgops-data/workspaces/agent-one",
        soulContents: "",
      }),
    });
    expect(createAgentRes.status).toBe(201);

    const startRes = await app.request(
      "http://localhost/api/agents/agent-one/start",
      {
        method: "POST",
        headers: { cookie },
      },
    );
    expect(startRes.status).toBe(200);

    const afterStartRes = await app.request(
      "http://localhost/api/agents/agent-one",
      {
        headers: { cookie },
      },
    );
    expect(afterStartRes.status).toBe(200);
    const afterStart = await afterStartRes.json();
    expect(afterStart.desiredState).toBe("RUNNING");
    expect(afterStart.runtimeState).toBe("STARTING");

    const stopRes = await app.request(
      "http://localhost/api/agents/agent-one/stop",
      {
        method: "POST",
        headers: { cookie },
      },
    );
    expect(stopRes.status).toBe(200);

    const afterStopRes = await app.request(
      "http://localhost/api/agents/agent-one",
      {
        headers: { cookie },
      },
    );
    expect(afterStopRes.status).toBe(200);
    const afterStop = await afterStopRes.json();
    expect(afterStop.desiredState).toBe("STOPPED");
    expect(afterStop.runtimeState).toBe("STOPPED");

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("does not mark agent events delivered while polling", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createAgentRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "agent-two",
        modelId: "openai:gpt-4o-mini",
        workspacePath: ".orgops-data/workspaces/agent-two",
        soulContents: "",
      }),
    });
    expect(createAgentRes.status).toBe(201);

    const createChannelRes = await app.request(
      "http://localhost/api/channels",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ name: "agent-two-inbox" }),
      },
    );
    expect(createChannelRes.status).toBe(201);
    const channel = (await createChannelRes.json()) as { id: string };
    const subscribeRes = await app.request(
      `http://localhost/api/channels/${channel.id}/subscribe`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          subscriberType: "AGENT",
          subscriberId: "agent-two",
        }),
      },
    );
    expect(subscribeRes.status).toBe(200);

    const eventRes = await app.request("http://localhost/api/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie,
      },
      body: JSON.stringify({
        type: "message.created",
        payload: { text: "hello agent-two" },
        source: "human:admin",
        channelId: channel.id,
      }),
    });
    expect(eventRes.status).toBe(201);
    const event = (await eventRes.json()) as { id: string };

    const uiListRes = await app.request(
      "http://localhost/api/events?agentName=agent-two&status=PENDING&limit=10",
      { headers: { cookie } },
    );
    expect(uiListRes.status).toBe(200);
    const uiList = (await uiListRes.json()) as Array<{
      id: string;
      status: string;
    }>;
    expect(uiList.some((row) => row.id === event.id)).toBe(true);
    expect(uiList.find((row) => row.id === event.id)?.status).toBe("PENDING");

    const runnerListRes = await app.request(
      "http://localhost/api/events?agentName=agent-two&status=PENDING&limit=10",
      { headers: { "x-orgops-runner-token": "test-token" } },
    );
    expect(runnerListRes.status).toBe(200);

    const afterRunnerRes = await app.request(
      "http://localhost/api/events?agentName=agent-two&status=PENDING&limit=10",
      { headers: { "x-orgops-runner-token": "test-token" } },
    );
    expect(afterRunnerRes.status).toBe(200);
    const afterRunner = (await afterRunnerRes.json()) as Array<{
      id: string;
      status: string;
    }>;
    expect(afterRunner.some((row) => row.id === event.id)).toBe(true);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("delivers channel events per agent receipt and finalizes after all recipients", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    for (const name of ["agent-a", "agent-b"]) {
      const createAgentRes = await app.request("http://localhost/api/agents", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          name,
          modelId: "openai:gpt-4o-mini",
          workspacePath: `.orgops-data/workspaces/${name}`,
          soulContents: "",
        }),
      });
      expect(createAgentRes.status).toBe(201);
    }

    const createChannelRes = await app.request(
      "http://localhost/api/channels",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ name: "fanout-channel" }),
      },
    );
    expect(createChannelRes.status).toBe(201);
    const channel = (await createChannelRes.json()) as { id: string };

    for (const subscriberId of ["agent-a", "agent-b"]) {
      const subscribeRes = await app.request(
        `http://localhost/api/channels/${channel.id}/subscribe`,
        {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ subscriberType: "AGENT", subscriberId }),
        },
      );
      expect(subscribeRes.status).toBe(200);
    }

    const eventRes = await app.request("http://localhost/api/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie,
      },
      body: JSON.stringify({
        type: "message.created",
        payload: { text: "fanout test" },
        source: "human:admin",
        channelId: channel.id,
      }),
    });
    expect(eventRes.status).toBe(201);
    const event = (await eventRes.json()) as { id: string };

    const pollAgentARes = await app.request(
      "http://localhost/api/events?agentName=agent-a&status=PENDING&limit=10",
      { headers: { "x-orgops-runner-token": "test-token" } },
    );
    expect(pollAgentARes.status).toBe(200);
    const pollAgentA = (await pollAgentARes.json()) as Array<{ id: string }>;
    expect(pollAgentA.some((row) => row.id === event.id)).toBe(true);
    const ackAgentARes = await app.request(
      `http://localhost/api/events/${event.id}/ack`,
      {
        method: "POST",
        headers: {
          "x-orgops-runner-token": "test-token",
          "x-orgops-agent-name": "agent-a",
        },
      },
    );
    expect(ackAgentARes.status).toBe(200);

    const afterAgentAStatusRes = await app.request(
      `http://localhost/api/events?channelId=${channel.id}&limit=10`,
      { headers: { cookie } },
    );
    expect(afterAgentAStatusRes.status).toBe(200);
    const afterAgentAStatus = (await afterAgentAStatusRes.json()) as Array<{
      id: string;
      status: string;
    }>;
    expect(afterAgentAStatus.find((row) => row.id === event.id)?.status).toBe(
      "PENDING",
    );

    const pollAgentBRes = await app.request(
      "http://localhost/api/events?agentName=agent-b&status=PENDING&limit=10",
      { headers: { "x-orgops-runner-token": "test-token" } },
    );
    expect(pollAgentBRes.status).toBe(200);
    const pollAgentB = (await pollAgentBRes.json()) as Array<{ id: string }>;
    expect(pollAgentB.some((row) => row.id === event.id)).toBe(true);
    const ackAgentBRes = await app.request(
      `http://localhost/api/events/${event.id}/ack`,
      {
        method: "POST",
        headers: {
          "x-orgops-runner-token": "test-token",
          "x-orgops-agent-name": "agent-b",
        },
      },
    );
    expect(ackAgentBRes.status).toBe(200);

    const afterAgentBStatusRes = await app.request(
      `http://localhost/api/events?channelId=${channel.id}&status=DELIVERED&limit=10`,
      { headers: { cookie } },
    );
    expect(afterAgentBStatusRes.status).toBe(200);
    const afterAgentBStatus = (await afterAgentBStatusRes.json()) as Array<{
      id: string;
      status: string;
    }>;
    expect(afterAgentBStatus.some((row) => row.id === event.id)).toBe(true);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("deletes teams and removes related memberships", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createTeamRes = await app.request("http://localhost/api/teams", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "Team Alpha" }),
    });
    expect(createTeamRes.status).toBe(201);
    const createTeamBody = (await createTeamRes.json()) as { id: string };

    const addMemberRes = await app.request(
      `http://localhost/api/teams/${createTeamBody.id}/members`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ memberType: "AGENT", memberId: "agent-one" }),
      },
    );
    expect(addMemberRes.status).toBe(200);

    const deleteRes = await app.request(
      `http://localhost/api/teams/${createTeamBody.id}`,
      {
        method: "DELETE",
        headers: { cookie },
      },
    );
    expect(deleteRes.status).toBe(200);

    const teamsRes = await app.request("http://localhost/api/teams", {
      headers: { cookie },
    });
    const teams = (await teamsRes.json()) as Array<{ id: string }>;
    expect(teams.some((team) => team.id === createTeamBody.id)).toBe(false);

    const membersRes = await app.request(
      `http://localhost/api/teams/${createTeamBody.id}/members`,
      {
        headers: { cookie },
      },
    );
    const members = await membersRes.json();
    expect(members).toEqual([]);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("allows TEAM channel subscriptions", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createChannelRes = await app.request(
      "http://localhost/api/channels",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ name: "team-targeted-channel" }),
      },
    );
    expect(createChannelRes.status).toBe(201);
    const createChannelBody = (await createChannelRes.json()) as { id: string };

    const createTeamRes = await app.request("http://localhost/api/teams", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "team-1" }),
    });
    expect(createTeamRes.status).toBe(201);
    const teamBody = (await createTeamRes.json()) as { id: string };

    const subscribeRes = await app.request(
      `http://localhost/api/channels/${createChannelBody.id}/subscribe`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          subscriberType: "TEAM",
          subscriberId: teamBody.id,
        }),
      },
    );
    expect(subscribeRes.status).toBe(200);

    const participantsRes = await app.request(
      `http://localhost/api/channels/${createChannelBody.id}/participants`,
      {
        headers: { cookie },
      },
    );
    const participants = await participantsRes.json();
    expect(participants).toEqual([
      {
        subscriberType: "TEAM",
        subscriberId: teamBody.id,
      },
    ]);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("deletes teams through POST action endpoint", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createTeamRes = await app.request("http://localhost/api/teams", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "Team Beta" }),
    });
    expect(createTeamRes.status).toBe(201);
    const createTeamBody = (await createTeamRes.json()) as { id: string };

    const deleteRes = await app.request(
      `http://localhost/api/teams/${createTeamBody.id}/delete`,
      {
        method: "POST",
        headers: { cookie },
      },
    );
    expect(deleteRes.status).toBe(200);

    const teamsRes = await app.request("http://localhost/api/teams", {
      headers: { cookie },
    });
    const teams = (await teamsRes.json()) as Array<{ id: string }>;
    expect(teams.some((team) => team.id === createTeamBody.id)).toBe(false);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("deletes channels and removes related subscriptions", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createChannelRes = await app.request(
      "http://localhost/api/channels",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ name: "deletable-channel" }),
      },
    );
    expect(createChannelRes.status).toBe(201);
    const createChannelBody = (await createChannelRes.json()) as { id: string };

    const createAgentRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "agent-one",
        modelId: "test:model",
        workspacePath: ".orgops-data/workspaces/agent-one",
      }),
    });
    expect(createAgentRes.status).toBe(201);

    const subscribeRes = await app.request(
      `http://localhost/api/channels/${createChannelBody.id}/subscribe`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          subscriberType: "AGENT",
          subscriberId: "agent-one",
        }),
      },
    );
    expect(subscribeRes.status).toBe(200);

    const orm = createDrizzleDb(db);
    const memoryTimestamp = Date.now();
    orm.insert(schema.channelMemoryFull)
      .values({
        agent_name: "agent-one",
        channel_id: createChannelBody.id,
        summary_text: "channel memory",
        last_processed_at: memoryTimestamp,
        version: 1,
        created_at: memoryTimestamp,
        updated_at: memoryTimestamp,
      })
      .run();
    orm.insert(schema.crossChannelMemoryFull)
      .values({
        agent_name: "agent-one",
        summary_text: "cross memory containing deleted channel",
        last_processed_at: memoryTimestamp,
        input_signature: "stale",
        version: 1,
        created_at: memoryTimestamp,
        updated_at: memoryTimestamp,
      })
      .run();
    orm.insert(schema.recurringSchedules)
      .values({
        id: "deleted-channel-schedule",
        channel_id: createChannelBody.id,
        target_agent_name: "agent-one",
        cron_expression: "0 * * * * *",
        timezone: "UTC",
        text: "must be cleaned up",
        status: "ACTIVE",
        misfire_policy: "FIRE_ONCE",
        next_fire_at: memoryTimestamp + 60_000,
        created_by_type: "HUMAN",
        version: 1,
        created_at: memoryTimestamp,
        updated_at: memoryTimestamp,
      })
      .run();

    const deleteRes = await app.request(
      `http://localhost/api/channels/${createChannelBody.id}/delete`,
      {
        method: "POST",
        headers: { cookie },
      },
    );
    expect(deleteRes.status).toBe(200);

    const channelsRes = await app.request("http://localhost/api/channels", {
      headers: { cookie },
    });
    const channels = (await channelsRes.json()) as Array<{ id: string }>;
    expect(
      channels.some((channel) => channel.id === createChannelBody.id),
    ).toBe(false);

    const participantsRes = await app.request(
      `http://localhost/api/channels/${createChannelBody.id}/participants`,
      {
        headers: { cookie },
      },
    );
    const participants = await participantsRes.json();
    expect(participants).toEqual([]);
    expect(
      orm
        .select()
        .from(schema.channelMemoryFull)
        .where(eq(schema.channelMemoryFull.channel_id, createChannelBody.id))
        .all(),
    ).toHaveLength(0);
    expect(
      orm
        .select()
        .from(schema.crossChannelMemoryFull)
        .where(eq(schema.crossChannelMemoryFull.agent_name, "agent-one"))
        .all(),
    ).toHaveLength(0);
    expect(
      orm
        .select()
        .from(schema.recurringSchedules)
        .where(eq(schema.recurringSchedules.channel_id, createChannelBody.id))
        .all(),
    ).toHaveLength(0);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("archives, restores, and deletes channels", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createChannelRes = await app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "archivable-channel" }),
    });
    expect(createChannelRes.status).toBe(201);
    const created = (await createChannelRes.json()) as { id: string };

    const archiveRes = await app.request(
      `http://localhost/api/channels/${created.id}/archive`,
      {
        method: "POST",
        headers: { cookie },
      },
    );
    expect(archiveRes.status).toBe(200);

    const activeChannelsRes = await app.request("http://localhost/api/channels", {
      headers: { cookie },
    });
    const activeChannels = (await activeChannelsRes.json()) as Array<{ id: string }>;
    expect(activeChannels.some((channel) => channel.id === created.id)).toBe(false);

    const allChannelsRes = await app.request(
      "http://localhost/api/channels?includeArchived=1",
      {
        headers: { cookie },
      },
    );
    const allChannels = (await allChannelsRes.json()) as Array<{
      id: string;
      archivedAt?: number | null;
    }>;
    expect(allChannels.find((channel) => channel.id === created.id)?.archivedAt).toEqual(
      expect.any(Number),
    );

    const unarchiveRes = await app.request(
      `http://localhost/api/channels/${created.id}/unarchive`,
      {
        method: "POST",
        headers: { cookie },
      },
    );
    expect(unarchiveRes.status).toBe(200);

    const restoredChannelsRes = await app.request("http://localhost/api/channels", {
      headers: { cookie },
    });
    const restoredChannels = (await restoredChannelsRes.json()) as Array<{ id: string }>;
    expect(restoredChannels.some((channel) => channel.id === created.id)).toBe(true);

    const deleteRes = await app.request(`http://localhost/api/channels/${created.id}`, {
      method: "DELETE",
      headers: { cookie },
    });
    expect(deleteRes.status).toBe(200);

    const deletedChannelsRes = await app.request(
      "http://localhost/api/channels?includeArchived=1",
      {
        headers: { cookie },
      },
    );
    const deletedChannels = (await deletedChannelsRes.json()) as Array<{ id: string }>;
    expect(deletedChannels.some((channel) => channel.id === created.id)).toBe(false);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("deletes all channels and clears channel subscriptions", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createAgentRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "agent-bulk-delete",
        modelId: "test:model",
        workspacePath: ".orgops-data/workspaces/agent-bulk-delete",
      }),
    });
    expect(createAgentRes.status).toBe(201);

    for (const channelName of ["bulk-delete-a", "bulk-delete-b"]) {
      const createChannelRes = await app.request(
        "http://localhost/api/channels",
        {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ name: channelName }),
        },
      );
      expect(createChannelRes.status).toBe(201);
      const channel = (await createChannelRes.json()) as { id: string };
      const subscribeRes = await app.request(
        `http://localhost/api/channels/${channel.id}/subscribe`,
        {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({
            subscriberType: "AGENT",
            subscriberId: "agent-bulk-delete",
          }),
        },
      );
      expect(subscribeRes.status).toBe(200);
    }

    const deleteRes = await app.request("http://localhost/api/channels", {
      method: "DELETE",
      headers: { cookie },
    });
    expect(deleteRes.status).toBe(200);
    const deleteBody = (await deleteRes.json()) as {
      ok: boolean;
      deletedCount: number;
    };
    expect(deleteBody.ok).toBe(true);
    expect(deleteBody.deletedCount).toBe(2);

    const channelsRes = await app.request("http://localhost/api/channels", {
      headers: { cookie },
    });
    const channels = (await channelsRes.json()) as Array<{ id: string }>;
    expect(channels).toEqual([]);

    const participantsRes = await app.request(
      "http://localhost/api/channels/nonexistent/participants",
      {
        headers: { cookie },
      },
    );
    expect(participantsRes.status).toBe(200);
    const participants = await participantsRes.json();
    expect(participants).toEqual([]);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("deletes missing channels idempotently", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const deleteRes = await app.request(
      "http://localhost/api/channels/missing-id/delete",
      {
        method: "POST",
        headers: { cookie },
      },
    );
    expect(deleteRes.status).toBe(200);
    const body = (await deleteRes.json()) as { ok: boolean; deleted: boolean };
    expect(body.ok).toBe(true);
    expect(body.deleted).toBe(false);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("allows explicit integration bridge kind and rejects direct kinds via /api/channels", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createSlackBridgeRes = await app.request(
      "http://localhost/api/channels",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          name: "slack:T1:C123",
          kind: "INTEGRATION_BRIDGE",
        }),
      },
    );
    expect(createSlackBridgeRes.status).toBe(201);
    const createdSlackBridge = (await createSlackBridgeRes.json()) as {
      id: string;
    };

    const channelsRes = await app.request("http://localhost/api/channels", {
      headers: { cookie },
    });
    expect(channelsRes.status).toBe(200);
    const channels = (await channelsRes.json()) as Array<{
      id: string;
      kind: string;
    }>;
    expect(
      channels.find((channel) => channel.id === createdSlackBridge.id)?.kind,
    ).toBe("INTEGRATION_BRIDGE");

    const invalidCreateRes = await app.request(
      "http://localhost/api/channels",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ name: "bad-direct", kind: "HUMAN_AGENT_DM" }),
      },
    );
    expect(invalidCreateRes.status).toBe(400);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("returns 409 when creating a duplicate channel name", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const firstCreateRes = await app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "dup-channel-name",
        kind: "INTEGRATION_BRIDGE",
      }),
    });
    expect(firstCreateRes.status).toBe(201);

    const secondCreateRes = await app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "dup-channel-name",
        kind: "INTEGRATION_BRIDGE",
      }),
    });
    expect(secondCreateRes.status).toBe(409);
    const secondCreateBody = (await secondCreateRes.json()) as {
      error?: string;
    };
    expect(secondCreateBody.error).toBe("Channel name already exists");

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("returns 409 when renaming a channel to an existing name", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const firstCreateRes = await app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "existing-channel",
        kind: "INTEGRATION_BRIDGE",
      }),
    });
    expect(firstCreateRes.status).toBe(201);

    const secondCreateRes = await app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "channel-to-rename",
        kind: "INTEGRATION_BRIDGE",
      }),
    });
    expect(secondCreateRes.status).toBe(201);
    const secondCreateBody = (await secondCreateRes.json()) as { id: string };

    const patchRes = await app.request(
      `http://localhost/api/channels/${secondCreateBody.id}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ name: "existing-channel" }),
      },
    );
    expect(patchRes.status).toBe(409);
    const patchBody = (await patchRes.json()) as { error?: string };
    expect(patchBody.error).toBe("Channel name already exists");

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("updates channel visibility between public and private", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createRes = await app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "visibility-update-channel",
        kind: "INTEGRATION_BRIDGE",
        visibility: "PUBLIC",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string };

    const makePrivateRes = await app.request(
      `http://localhost/api/channels/${created.id}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ visibility: "PRIVATE" }),
      },
    );
    expect(makePrivateRes.status).toBe(200);

    const listAfterPrivateRes = await app.request("http://localhost/api/channels", {
      headers: { cookie },
    });
    expect(listAfterPrivateRes.status).toBe(200);
    const listAfterPrivate = (await listAfterPrivateRes.json()) as Array<{
      id: string;
      visibility?: string;
    }>;
    expect(listAfterPrivate.find((channel) => channel.id === created.id)?.visibility).toBe("PRIVATE");

    const makePublicRes = await app.request(
      `http://localhost/api/channels/${created.id}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ visibility: "PUBLIC" }),
      },
    );
    expect(makePublicRes.status).toBe(200);

    const listAfterPublicRes = await app.request("http://localhost/api/channels", {
      headers: { cookie },
    });
    expect(listAfterPublicRes.status).toBe(200);
    const listAfterPublic = (await listAfterPublicRes.json()) as Array<{
      id: string;
      visibility?: string;
    }>;
    expect(listAfterPublic.find((channel) => channel.id === created.id)?.visibility).toBe("PUBLIC");

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("stores and returns channel metadata for integration bridge channels", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createRes = await app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "slack-bridge-metadata",
        kind: "INTEGRATION_BRIDGE",
        metadata: {
          integrationBridge: {
            provider: "slack",
            connection: "worker1",
            teamId: "T123",
            channelId: "C456",
            threadTs: "1710000000.000100",
          },
        },
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string };

    const listRes = await app.request("http://localhost/api/channels", {
      headers: { cookie },
    });
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as Array<{
      id: string;
      metadata?: {
        integrationBridge?: {
          provider?: string;
          channelId?: string;
          threadTs?: string;
        };
      } | null;
    }>;
    const row = list.find((channel) => channel.id === created.id);
    expect(row?.metadata?.integrationBridge?.provider).toBe("slack");
    expect(row?.metadata?.integrationBridge?.channelId).toBe("C456");
    expect(row?.metadata?.integrationBridge?.threadTs).toBe(
      "1710000000.000100",
    );

    const patchRes = await app.request(
      `http://localhost/api/channels/${created.id}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          metadata: {
            integrationBridge: {
              provider: "slack",
              connection: "worker1",
              teamId: "T123",
              dmUserId: "U999",
            },
          },
        }),
      },
    );
    expect(patchRes.status).toBe(200);

    const listAfterPatchRes = await app.request(
      "http://localhost/api/channels",
      {
        headers: { cookie },
      },
    );
    expect(listAfterPatchRes.status).toBe(200);
    const listAfterPatch = (await listAfterPatchRes.json()) as Array<{
      id: string;
      metadata?: {
        integrationBridge?: {
          dmUserId?: string;
        };
      } | null;
    }>;
    const patched = listAfterPatch.find((channel) => channel.id === created.id);
    expect(patched?.metadata?.integrationBridge?.dmUserId).toBe("U999");

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("ensures human-agent direct channel from authenticated user", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createAgentRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "coordinator",
        modelId: "test:model",
        workspacePath: ".orgops-data/workspaces/coordinator",
      }),
    });
    expect(createAgentRes.status).toBe(201);

    const ensureRes = await app.request(
      "http://localhost/api/channels/direct/human-agent",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ agentName: "coordinator" }),
      },
    );
    expect(ensureRes.status).toBe(201);
    const channel = (await ensureRes.json()) as { id: string; kind: string };
    expect(channel.kind).toBe("HUMAN_AGENT_DM");

    const participantsRes = await app.request(
      `http://localhost/api/channels/${channel.id}/participants`,
      {
        headers: { cookie },
      },
    );
    expect(participantsRes.status).toBe(200);
    const participants = (await participantsRes.json()) as Array<{
      subscriberType: string;
      subscriberId: string;
    }>;
    expect(participants).toEqual([
      { subscriberType: "AGENT", subscriberId: "coordinator" },
      { subscriberType: "HUMAN", subscriberId: "admin" },
    ]);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("rejects human-agent direct channel for unknown agent", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const ensureRes = await app.request(
      "http://localhost/api/channels/direct/human-agent",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ agentName: "slack" }),
      },
    );
    expect(ensureRes.status).toBe(404);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("rejects agent-agent direct channel when participant agent is unknown", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const ensureRes = await app.request(
      "http://localhost/api/channels/direct/agent-agent",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-orgops-runner-token": "test-token",
        },
        body: JSON.stringify({
          leftAgentName: "coordinator",
          rightAgentName: "browser-use",
        }),
      },
    );
    expect(ensureRes.status).toBe(404);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("uses authenticated human source when creating events", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createChannelRes = await app.request(
      "http://localhost/api/channels",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ name: "source-test-channel" }),
      },
    );
    expect(createChannelRes.status).toBe(201);
    const createChannelBody = (await createChannelRes.json()) as { id: string };

    const eventRes = await app.request("http://localhost/api/events", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        type: "message.created",
        payload: { text: "hello" },
        source: "human:spoofed-user",
        channelId: createChannelBody.id,
      }),
    });
    expect(eventRes.status).toBe(201);
    const created = (await eventRes.json()) as { source: string };
    expect(created.source).toBe("human:admin");

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("clears all events", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const eventRes = await app.request("http://localhost/api/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie,
      },
      body: JSON.stringify({
        type: "message.created",
        payload: { text: "to be deleted" },
        source: "human:admin",
        channelId: "cleanup-channel",
      }),
    });
    expect(eventRes.status).toBe(201);

    const clearRes = await app.request("http://localhost/api/events", {
      method: "DELETE",
      headers: { cookie },
    });
    expect(clearRes.status).toBe(200);

    const listRes = await app.request("http://localhost/api/events?limit=10", {
      headers: { cookie },
    });
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as Array<{
      type: string;
      payload?: unknown;
    }>;
    expect(list.length).toBe(1);
    expect(list[0]?.type).toBe("audit.events.cleared");
    const payload = (list[0]?.payload ?? {}) as {
      scope?: string;
      deletedCount?: number;
    };
    expect(payload.scope).toBe("all");
    expect(payload.deletedCount).toBe(1);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("clears only matching events when delete filters are provided", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const eventInputs = [
      {
        type: "message.created",
        payload: { text: "delete me 1" },
        source: "human:admin",
        channelId: "channel-a",
      },
      {
        type: "message.created",
        payload: { text: "delete me 2" },
        source: "human:admin",
        channelId: "channel-a",
      },
      {
        type: "process.started",
        payload: {
          processId: "proc-keep-1",
          cmd: "echo keep",
        },
        source: "system",
        channelId: "channel-a",
      },
      {
        type: "message.created",
        payload: { text: "keep different channel" },
        source: "human:admin",
        channelId: "channel-b",
      },
    ];

    for (const input of eventInputs) {
      const createRes = await app.request("http://localhost/api/events", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify(input),
      });
      expect(createRes.status).toBe(201);
    }

    const clearRes = await app.request(
      "http://localhost/api/events?channelId=channel-a&type=message.created",
      {
        method: "DELETE",
        headers: { cookie },
      },
    );
    expect(clearRes.status).toBe(200);

    const channelARes = await app.request(
      "http://localhost/api/events?channelId=channel-a&all=1&order=asc",
      {
        headers: { cookie },
      },
    );
    expect(channelARes.status).toBe(200);
    const channelAEvents = (await channelARes.json()) as Array<{
      type: string;
      payload?: unknown;
    }>;
    const channelATypes = channelAEvents.map((event) => event.type);
    expect(channelATypes.includes("process.started")).toBe(true);
    expect(channelATypes.includes("audit.events.cleared")).toBe(true);
    expect(channelAEvents.length).toBe(2);
    const auditEvent = channelAEvents.find(
      (event) => event.type === "audit.events.cleared",
    );
    const auditPayload = (auditEvent?.payload ?? {}) as {
      scope?: string;
      deletedCount?: number;
    };
    expect(auditPayload.scope).toBe("filtered");
    expect(auditPayload.deletedCount).toBe(2);

    const channelBRes = await app.request(
      "http://localhost/api/events?channelId=channel-b&all=1&order=asc",
      {
        headers: { cookie },
      },
    );
    expect(channelBRes.status).toBe(200);
    const channelBEvents = (await channelBRes.json()) as Array<{
      type: string;
    }>;
    expect(channelBEvents.length).toBe(1);
    expect(channelBEvents[0]?.type).toBe("message.created");

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("clears only channel messages via dedicated endpoint and leaves audit trace", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createEvents = [
      {
        type: "message.created",
        payload: { text: "delete me 1" },
        source: "human:admin",
        channelId: "chat-a",
      },
      {
        type: "message.created",
        payload: { text: "delete me 2" },
        source: "human:admin",
        channelId: "chat-a",
      },
      {
        type: "process.started",
        payload: {
          processId: "proc-keep-2",
          cmd: "echo keep",
        },
        source: "system",
        channelId: "chat-a",
      },
      {
        type: "message.created",
        payload: { text: "different channel" },
        source: "human:admin",
        channelId: "chat-b",
      },
    ];
    for (const input of createEvents) {
      const createRes = await app.request("http://localhost/api/events", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify(input),
      });
      expect(createRes.status).toBe(201);
    }

    const clearRes = await app.request(
      "http://localhost/api/channels/chat-a/messages",
      {
        method: "DELETE",
        headers: { cookie },
      },
    );
    expect(clearRes.status).toBe(200);
    const clearBody = (await clearRes.json()) as { deletedCount?: number };
    expect(clearBody.deletedCount).toBe(2);

    const chatARes = await app.request(
      "http://localhost/api/events?channelId=chat-a&all=1&order=asc",
      {
        headers: { cookie },
      },
    );
    expect(chatARes.status).toBe(200);
    const chatAEvents = (await chatARes.json()) as Array<{
      type: string;
      payload?: unknown;
    }>;
    const chatATypes = chatAEvents.map((event) => event.type);
    expect(chatATypes.includes("process.started")).toBe(true);
    expect(chatATypes.includes("audit.events.cleared")).toBe(true);
    expect(chatATypes.includes("message.created")).toBe(false);

    const auditEvent = chatAEvents.find(
      (event) => event.type === "audit.events.cleared",
    );
    const payload = (auditEvent?.payload ?? {}) as {
      scope?: string;
      deletedCount?: number;
    };
    expect(payload.scope).toBe("channel_messages");
    expect(payload.deletedCount).toBe(2);

    const chatBRes = await app.request(
      "http://localhost/api/events?channelId=chat-b&all=1&order=asc",
      {
        headers: { cookie },
      },
    );
    expect(chatBRes.status).toBe(200);
    const chatBEvents = (await chatBRes.json()) as Array<{ type: string }>;
    expect(chatBEvents.length).toBe(1);
    expect(chatBEvents[0]?.type).toBe("message.created");

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("returns all events when all=1", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    for (let index = 0; index < 120; index += 1) {
      const eventRes = await app.request("http://localhost/api/events", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie,
        },
        body: JSON.stringify({
          type: "message.created",
          payload: { text: `event-${index}` },
          source: "human:admin",
          channelId: "bulk-channel",
        }),
      });
      expect(eventRes.status).toBe(201);
    }

    const defaultListRes = await app.request(
      "http://localhost/api/events?order=desc",
      {
        headers: { cookie },
      },
    );
    expect(defaultListRes.status).toBe(200);
    const defaultList = (await defaultListRes.json()) as unknown[];
    expect(defaultList.length).toBe(100);

    const allListRes = await app.request(
      "http://localhost/api/events?all=1&order=desc",
      {
        headers: { cookie },
      },
    );
    expect(allListRes.status).toBe(200);
    const allList = (await allListRes.json()) as unknown[];
    expect(allList.length).toBe(120);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("returns aggregate event stats from /api/events/stats", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const insert = db.prepare(
      "INSERT INTO events (id, type, payload_json, source, channel_id, created_at, status) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    insert.run("stats-1", "message.created", "{}", "human:admin", null, 1000, "DELIVERED");
    insert.run("stats-2", "message.created", "{}", "human:admin", null, 1001, "PENDING");
    insert.run("stats-3", "message.created", "{}", "human:admin", null, 1002, "PENDING");
    insert.run("stats-4", "message.created", "{}", "human:admin", null, 1003, "FAILED");

    const statsRes = await app.request("http://localhost/api/events/stats", {
      headers: { cookie },
    });
    expect(statsRes.status).toBe(200);
    const stats = (await statsRes.json()) as {
      total: number;
      byStatus: Record<string, number>;
    };
    expect(stats.total).toBe(4);
    expect(stats.byStatus.PENDING).toBe(2);
    expect(stats.byStatus.DELIVERED).toBe(1);
    expect(stats.byStatus.FAILED).toBe(1);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("caps all=1 event listings at 10000 rows", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const insert = db.prepare(
      "INSERT INTO events (id, type, payload_json, source, channel_id, created_at, status) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    const insertMany = db.transaction((count: number) => {
      for (let index = 0; index < count; index += 1) {
        insert.run(`cap-${index}`, "message.created", "{}", "human:admin", null, index, "DELIVERED");
      }
    });
    insertMany(10_050);

    const allListRes = await app.request(
      "http://localhost/api/events?all=1&order=desc",
      {
        headers: { cookie },
      },
    );
    expect(allListRes.status).toBe(200);
    const allList = (await allListRes.json()) as Array<{ id: string }>;
    expect(allList.length).toBe(10_000);
    expect(allList[0]?.id).toBe("cap-10049");

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("honors explicit limit even when all=1", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const insert = db.prepare(
      "INSERT INTO events (id, type, payload_json, source, channel_id, created_at, status) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    for (let index = 0; index < 20; index += 1) {
      insert.run(`limit-${index}`, "message.created", "{}", "human:admin", null, index, "DELIVERED");
    }

    const listRes = await app.request(
      "http://localhost/api/events?all=1&limit=5&order=asc",
      { headers: { cookie } },
    );
    expect(listRes.status).toBe(200);
    expect(((await listRes.json()) as unknown[]).length).toBe(5);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("does not JSON-parse oversized event payloads in listings", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const legacyPayloadJson = JSON.stringify({ blob: "n".repeat(300_000) });
    db.prepare(
      "INSERT INTO events (id, type, payload_json, source, channel_id, created_at, status) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(
      "huge-1",
      "tool.executed",
      legacyPayloadJson,
      "agent:tester",
      null,
      1,
      "DELIVERED",
    );

    const listRes = await app.request("http://localhost/api/events?order=asc", {
      headers: { cookie },
    });
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as Array<{
      id: string;
      payloadTruncated?: boolean;
      payload?: { truncated?: boolean };
    }>;
    expect(list[0]?.id).toBe("huge-1");
    expect(list[0]?.payloadTruncated).toBe(true);
    expect(list[0]?.payload?.truncated).toBe(true);

    const chunkRes = await app.request(
      "http://localhost/api/events/huge-1/payload?offset=10&limit=25",
      { headers: { cookie } },
    );
    expect(chunkRes.status).toBe(200);
    const chunk = (await chunkRes.json()) as {
      storage?: string;
      totalChars?: number;
      offset?: number;
      chunk?: string;
      nextOffset?: number;
      done?: boolean;
    };
    expect(chunk.storage).toBe("db");
    expect(chunk.totalChars).toBe(legacyPayloadJson.length);
    expect(chunk.offset).toBe(10);
    expect(chunk.chunk).toBe(legacyPayloadJson.slice(10, 35));
    expect(chunk.nextOffset).toBe(35);
    expect(chunk.done).toBe(false);

    const emojiPayloadJson = JSON.stringify({
      note: `${"🦞".repeat(12)}tail`,
    });
    db.prepare(
      "INSERT INTO events (id, type, payload_json, source, channel_id, created_at, status) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(
      "emoji-1",
      "process.output",
      emojiPayloadJson,
      "system:process-runner",
      null,
      2,
      "DELIVERED",
    );
    let emojiOffset = 0;
    let emojiJoined = "";
    for (let step = 0; step < 20 && emojiOffset < emojiPayloadJson.length; step += 1) {
      const emojiChunkRes = await app.request(
        `http://localhost/api/events/emoji-1/payload?offset=${emojiOffset}&limit=8`,
        { headers: { cookie } },
      );
      expect(emojiChunkRes.status).toBe(200);
      const emojiChunk = (await emojiChunkRes.json()) as {
        chunk?: string;
        nextOffset?: number;
        done?: boolean;
      };
      emojiJoined += emojiChunk.chunk ?? "";
      expect(emojiChunk.nextOffset).toBeGreaterThan(emojiOffset);
      if ([...(emojiChunk.chunk ?? "")].some((character) => (character.codePointAt(0) ?? 0) > 0xffff)) {
        expect(emojiChunk.nextOffset).toBeLessThan(emojiOffset + (emojiChunk.chunk ?? "").length);
      }
      emojiOffset = emojiChunk.nextOffset ?? emojiOffset;
      if (emojiChunk.done) break;
    }
    expect(emojiJoined).toBe(emojiPayloadJson);
    expect(JSON.parse(emojiJoined)).toEqual(JSON.parse(emojiPayloadJson));

    const postedPayload = { tool: "probe", output: "x".repeat(300_000) };
    const postRes = await app.request("http://localhost/api/events", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        type: "tool.executed",
        source: "agent:tester",
        payload: postedPayload,
      }),
    });
    expect(postRes.status).toBe(201);
    const posted = (await postRes.json()) as {
      id: string;
      payloadTruncated?: boolean;
      payloadRef?: { storage?: string; totalChars?: number; sha256?: string };
    };
    expect(posted.payloadTruncated).toBe(true);
    expect(posted.payloadRef?.storage).toBe("file");

    const storedEvent = db
      .prepare("SELECT payload_json FROM events WHERE id = ?")
      .get(posted.id) as { payload_json: string };
    expect(storedEvent.payload_json.length).toBeLessThan(1_000);
    const blob = db
      .prepare("SELECT storage_path, char_length, byte_length, sha256 FROM event_payload_blobs WHERE event_id = ?")
      .get(posted.id) as {
        storage_path: string;
        char_length: number;
        byte_length: number;
        sha256: string;
      };
    const postedPayloadJson = JSON.stringify(postedPayload);
    expect(blob.char_length).toBe(postedPayloadJson.length);
    expect(blob.byte_length).toBe(Buffer.byteLength(postedPayloadJson, "utf8"));
    expect(blob.sha256).toBe(createHash("sha256").update(postedPayloadJson).digest("hex"));
    expect(existsSync(join(dataDir, blob.storage_path))).toBe(true);

    const fileChunkRes = await app.request(
      `http://localhost/api/events/${encodeURIComponent(posted.id)}/payload?offset=20&limit=30`,
      { headers: { cookie } },
    );
    expect(fileChunkRes.status).toBe(200);
    const fileChunk = (await fileChunkRes.json()) as {
      storage?: string;
      totalChars?: number;
      chunk?: string;
      sha256?: string;
    };
    expect(fileChunk.storage).toBe("file");
    expect(fileChunk.totalChars).toBe(postedPayloadJson.length);
    expect(fileChunk.chunk).toBe(postedPayloadJson.slice(20, 50));
    expect(fileChunk.sha256).toBe(blob.sha256);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("pages older events with before", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const insert = db.prepare(
      "INSERT INTO events (id, type, payload_json, source, channel_id, created_at, status) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    insert.run("before-1", "message.created", "{}", "human:admin", null, 1000, "DELIVERED");
    insert.run("before-2", "message.created", "{}", "human:admin", null, 2000, "DELIVERED");
    insert.run("before-3", "message.created", "{}", "human:admin", null, 3000, "DELIVERED");

    const olderRes = await app.request(
      "http://localhost/api/events?order=desc&before=3000",
      {
        headers: { cookie },
      },
    );
    expect(olderRes.status).toBe(200);
    const older = (await olderRes.json()) as Array<{ id: string }>;
    expect(older.map((row) => row.id)).toEqual(["before-2", "before-1"]);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("hides future scheduled events from non-runner event feeds", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createAgentRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "agent-future",
        modelId: "openai:gpt-4o-mini",
        workspacePath: ".orgops-data/workspaces/agent-future",
        soulContents: "",
      }),
    });
    expect(createAgentRes.status).toBe(201);

    const createChannelRes = await app.request(
      "http://localhost/api/channels",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ name: "future-schedule-channel" }),
      },
    );
    expect(createChannelRes.status).toBe(201);
    const channel = (await createChannelRes.json()) as { id: string };

    const subscribeRes = await app.request(
      `http://localhost/api/channels/${channel.id}/subscribe`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          subscriberType: "AGENT",
          subscriberId: "agent-future",
        }),
      },
    );
    expect(subscribeRes.status).toBe(200);

    const immediateRes = await app.request("http://localhost/api/events", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        type: "message.created",
        payload: { text: "immediate message" },
        source: "human:admin",
        channelId: channel.id,
      }),
    });
    expect(immediateRes.status).toBe(201);
    const immediateEvent = (await immediateRes.json()) as { id: string };

    const futureRes = await app.request("http://localhost/api/events", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        type: "message.created",
        payload: { text: "future reminder" },
        source: "agent:agent-future",
        channelId: channel.id,
        deliverAt: Date.now() + 60_000,
      }),
    });
    expect(futureRes.status).toBe(201);
    const futureEvent = (await futureRes.json()) as { id: string };

    const pastScheduledRes = await app.request("http://localhost/api/events", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        type: "message.created",
        payload: { text: "past scheduled message" },
        source: "agent:agent-future",
        channelId: channel.id,
        deliverAt: Date.now() - 60_000,
      }),
    });
    expect(pastScheduledRes.status).toBe(201);
    const pastScheduledEvent = (await pastScheduledRes.json()) as { id: string };

    const uiFeedRes = await app.request(
      `http://localhost/api/events?channelId=${channel.id}&limit=50`,
      { headers: { cookie } },
    );
    expect(uiFeedRes.status).toBe(200);
    const uiFeed = (await uiFeedRes.json()) as Array<{ id: string }>;
    expect(uiFeed.some((row) => row.id === immediateEvent.id)).toBe(true);
    expect(uiFeed.some((row) => row.id === futureEvent.id)).toBe(false);

    const scheduledRes = await app.request(
      `http://localhost/api/events?channelId=${channel.id}&scheduled=1&limit=50`,
      { headers: { cookie } },
    );
    expect(scheduledRes.status).toBe(200);
    const scheduled = (await scheduledRes.json()) as Array<{ id: string }>;
    expect(scheduled.some((row) => row.id === futureEvent.id)).toBe(true);
    expect(scheduled.some((row) => row.id === pastScheduledEvent.id)).toBe(false);

    const scheduledAllRes = await app.request(
      `http://localhost/api/events?channelId=${channel.id}&scheduled=1&includeConsumed=1&limit=50`,
      { headers: { cookie } },
    );
    expect(scheduledAllRes.status).toBe(200);
    const scheduledAll = (await scheduledAllRes.json()) as Array<{ id: string }>;
    expect(scheduledAll.some((row) => row.id === futureEvent.id)).toBe(true);
    expect(scheduledAll.some((row) => row.id === pastScheduledEvent.id)).toBe(true);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("updates and deletes a future scheduled event by id", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createAgentRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "agent-future",
        modelId: "openai:gpt-4o-mini",
        workspacePath: ".orgops-data/workspaces/agent-future",
        soulContents: "",
      }),
    });
    expect(createAgentRes.status).toBe(201);

    const createChannelRes = await app.request(
      "http://localhost/api/channels",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ name: "scheduled-manage-channel" }),
      },
    );
    expect(createChannelRes.status).toBe(201);
    const channel = (await createChannelRes.json()) as { id: string };

    const subscribeRes = await app.request(
      `http://localhost/api/channels/${channel.id}/subscribe`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          subscriberType: "AGENT",
          subscriberId: "agent-future",
        }),
      },
    );
    expect(subscribeRes.status).toBe(200);

    const deliverAt = Date.now() + 120_000;
    const createRes = await app.request("http://localhost/api/events", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        type: "agent.scheduled.trigger",
        payload: { text: "original", targetAgentName: "agent-future" },
        source: "system:scheduler",
        channelId: channel.id,
        deliverAt,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string };

    const updatedDeliverAt = Date.now() + 240_000;
    const patchRes = await app.request(
      `http://localhost/api/events/${created.id}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          deliverAt: updatedDeliverAt,
          payload: { text: "updated", targetAgentName: "agent-future" },
        }),
      },
    );
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      id: string;
      deliverAt?: number;
      payload?: { text?: string };
    };
    expect(patched.id).toBe(created.id);
    expect(patched.deliverAt).toBe(updatedDeliverAt);
    expect(patched.payload?.text).toBe("updated");

    const deleteRes = await app.request(
      `http://localhost/api/events/${created.id}`,
      {
        method: "DELETE",
        headers: { cookie },
      },
    );
    expect(deleteRes.status).toBe(200);
    const deleteBody = (await deleteRes.json()) as {
      ok: boolean;
      deleted: boolean;
    };
    expect(deleteBody.ok).toBe(true);
    expect(deleteBody.deleted).toBe(true);

    const getDeletedRes = await app.request(
      `http://localhost/api/events/${created.id}`,
      {
        headers: { cookie },
      },
    );
    expect(getDeletedRes.status).toBe(404);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("rejects update/delete when event is not future-scheduled", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createRes = await app.request("http://localhost/api/events", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        type: "message.created",
        payload: { text: "immediate" },
        source: "human:admin",
        channelId: "scheduled-guard-channel",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string };

    const patchRes = await app.request(
      `http://localhost/api/events/${created.id}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ deliverAt: Date.now() + 60_000 }),
      },
    );
    expect(patchRes.status).toBe(409);

    const deleteRes = await app.request(
      `http://localhost/api/events/${created.id}`,
      {
        method: "DELETE",
        headers: { cookie },
      },
    );
    expect(deleteRes.status).toBe(409);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("cleans an agent workspace directory", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      projectRoot: dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const workspacePath = join(dataDir, ".orgops-data", "workspaces", "agent-cleanup");
    const testFilePath = join(workspacePath, "stale.txt");
    mkdirSync(workspacePath, { recursive: true });
    writeFileSync(testFilePath, "stale-data", "utf-8");
    expect(readFileSync(testFilePath, "utf-8")).toBe("stale-data");

    const createAgentRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "agent-cleanup",
        modelId: "openai:gpt-4o-mini",
        workspacePath,
        soulContents: "",
      }),
    });
    expect(createAgentRes.status).toBe(201);

    const cleanupRes = await app.request(
      "http://localhost/api/agents/agent-cleanup/cleanup-workspace",
      {
        method: "POST",
        headers: { cookie },
      },
    );
    expect(cleanupRes.status).toBe(200);

    expect(existsSync(workspacePath)).toBe(true);
    expect(existsSync(testFilePath)).toBe(false);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("rejects root-level workspace cleanup paths", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createAgentRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "agent-root-cleanup",
        modelId: "openai:gpt-4o-mini",
        workspacePath: "/agent-root-cleanup",
        soulContents: "",
      }),
    });
    expect(createAgentRes.status).toBe(201);

    const cleanupRes = await app.request(
      "http://localhost/api/agents/agent-root-cleanup/cleanup-workspace",
      {
        method: "POST",
        headers: { cookie },
      },
    );
    expect(cleanupRes.status).toBe(400);
    await expect(cleanupRes.json()).resolves.toEqual({
      error: "Refusing to clean unsafe workspace path",
    });

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("records workspace cleanup audit event in agent lifecycle channel", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      projectRoot: dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const agentName = "agent-cleanup-lifecycle";
    const workspacePath = join(dataDir, ".orgops-data", "workspaces", agentName);
    mkdirSync(workspacePath, { recursive: true });
    const createAgentRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: agentName,
        modelId: "openai:gpt-4o-mini",
        workspacePath,
        soulContents: "",
      }),
    });
    expect(createAgentRes.status).toBe(201);

    const createLifecycleRes = await app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: `agent.lifecycle.${agentName}` }),
    });
    expect(createLifecycleRes.status).toBe(201);
    const lifecycleChannel = (await createLifecycleRes.json()) as { id: string };

    const subscribeRes = await app.request(
      `http://localhost/api/channels/${lifecycleChannel.id}/subscribe`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          subscriberType: "AGENT",
          subscriberId: agentName,
        }),
      },
    );
    expect(subscribeRes.status).toBe(200);

    const cleanupRes = await app.request(
      `http://localhost/api/agents/${agentName}/cleanup-workspace`,
      {
        method: "POST",
        headers: { cookie },
      },
    );
    expect(cleanupRes.status).toBe(200);

    const auditRes = await app.request(
      "http://localhost/api/events?type=audit.workspace.cleaned&order=desc&limit=1",
      { headers: { cookie } },
    );
    expect(auditRes.status).toBe(200);
    const events = (await auditRes.json()) as Array<{ channelId?: string; payload?: { agentName?: string } }>;
    expect(events.length).toBeGreaterThan(0);
    expect(events[0]?.payload?.agentName).toBe(agentName);
    expect(events[0]?.channelId).toBe(lifecycleChannel.id);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("signals a single running process by id", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";
    await createProcessTestAgent(app, cookie, "test-agent");

    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"]);
    const processId = randomUUID();
    try {
      const createProcessRes = await app.request(
        "http://localhost/api/processes",
        {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({
            id: processId,
            agentName: "test-agent",
            cmd: "sleep 30",
            cwd: dataDir,
            pid: child.pid ?? null,
            state: "RUNNING",
            startedAt: Date.now(),
          }),
        },
      );
      expect(createProcessRes.status).toBe(201);

      const exitRes = await app.request(
        `http://localhost/api/processes/${processId}`,
        {
          method: "DELETE",
          headers: { cookie },
        },
      );
      expect(exitRes.status).toBe(200);
      const body = (await exitRes.json()) as { ok: boolean; signaled: boolean };
      expect(body.ok).toBe(true);
      expect(body.signaled).toBe(true);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("stores process output events as delivered when requested", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const orm = createDrizzleDb(db);
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";
    await createProcessTestAgent(app, cookie, "wrapper-output-test");

    const channelId = randomUUID();
    const processId = randomUUID();
    const now = Date.now();
    orm
      .insert(schema.channels)
      .values({
        id: channelId,
        name: "agent.lifecycle.wrapper-output-test",
        description: null,
        metadata_json: null,
        visibility: "PUBLIC",
        owner_human_id: null,
        kind: "GROUP",
        direct_participant_key: null,
        created_at: now,
      })
      .run();
    orm
      .insert(schema.channelSubscriptions)
      .values({
        channel_id: channelId,
        subscriber_type: "AGENT",
        subscriber_id: "wrapper-output-test",
      })
      .run();

    const createProcessRes = await app.request("http://localhost/api/processes", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        id: processId,
        agentName: "wrapper-output-test",
        channelId,
        cmd: "gateway",
        cwd: "/tmp",
        state: "RUNNING",
      }),
    });
    expect(createProcessRes.status).toBe(201);

    const outputRes = await app.request(
      `http://localhost/api/processes/${processId}/output`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          id: randomUUID(),
          seq: 1,
          stream: "STDOUT",
          text: "gateway ready\n",
          source: "system:runner:wrapper",
          status: "DELIVERED",
        }),
      },
    );
    expect(outputRes.status).toBe(201);

    const outputEvent = orm
      .select()
      .from(schema.events)
      .where(eq(schema.events.type, "process.output"))
      .get();
    expect(outputEvent?.channel_id).toBe(channelId);
    expect(outputEvent?.status).toBe("DELIVERED");

    const receipt = orm
      .select()
      .from(schema.eventReceipts)
      .where(eq(schema.eventReceipts.event_id, outputEvent?.id ?? ""))
      .get();
    expect(receipt?.agent_name).toBe("wrapper-output-test");
    expect(receipt?.status).toBe("DELIVERED");
    expect(typeof receipt?.delivered_at).toBe("number");

    // When emitEvent is false, output is persisted to process_output (for shell_tail/Processes UI)
    // without inserting or broadcasting a channel process.output event.
    const quietRes = await app.request(
      `http://localhost/api/processes/${processId}/output`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          id: randomUUID(),
          seq: 2,
          stream: "STDOUT",
          text: "quiet chunk\n",
          source: "system:process-runner",
          status: "DELIVERED",
          emitEvent: false,
        }),
      },
    );
    expect(quietRes.status).toBe(201);
    const allProcessOutputEvents = orm
      .select()
      .from(schema.events)
      .where(eq(schema.events.type, "process.output"))
      .all();
    expect(allProcessOutputEvents).toHaveLength(1);
    const tailRes = await app.request(
      `http://localhost/api/processes/${processId}/output`,
      { headers: { cookie } },
    );
    expect(tailRes.status).toBe(200);
    const tailRows = (await tailRes.json()) as Array<{ seq: number; text: string }>;
    expect(tailRows.map((row) => row.text)).toEqual(["gateway ready\n", "quiet chunk\n"]);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("stores process exit diagnostics in process.exited payload", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";
    await createProcessTestAgent(app, cookie, "process-exit-test");

    const processId = randomUUID();
    const createRes = await app.request("http://localhost/api/processes", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        id: processId,
        agentName: "process-exit-test",
        cmd: "wrapped-runtime",
        cwd: dataDir,
        state: "RUNNING",
      }),
    });
    expect(createRes.status).toBe(201);

    const exitRes = await app.request(`http://localhost/api/processes/${processId}/exit`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        exitCode: null,
        signal: "SIGTERM",
        timedOut: true,
        terminationReason: "timed out and was terminated (SIGTERM)",
      }),
    });
    expect(exitRes.status).toBe(200);

    const eventRow = db
      .prepare(
        "SELECT payload_json FROM events WHERE type = 'process.exited' ORDER BY created_at DESC LIMIT 1",
      )
      .get() as { payload_json: string } | undefined;
    expect(eventRow).toBeTruthy();
    const payload = JSON.parse(eventRow?.payload_json ?? "{}") as Record<string, unknown>;
    expect(payload.processId).toBe(processId);
    expect(payload.signal).toBe("SIGTERM");
    expect(payload.timedOut).toBe(true);
    expect(payload.terminationReason).toBe("timed out and was terminated (SIGTERM)");

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("reconciles missing running processes as exited on refresh", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";
    await createProcessTestAgent(app, cookie, "test-agent");

    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"]);
    const processId = randomUUID();
    try {
      const createProcessRes = await app.request(
        "http://localhost/api/processes",
        {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({
            id: processId,
            agentName: "test-agent",
            cmd: "sleep 30",
            cwd: dataDir,
            pid: child.pid ?? null,
            state: "RUNNING",
            startedAt: Date.now(),
          }),
        },
      );
      expect(createProcessRes.status).toBe(201);

      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      await new Promise((resolve) => setTimeout(resolve, 25));

      const listRes = await app.request(
        "http://localhost/api/processes?reconcile=1",
        {
          headers: { cookie },
        },
      );
      expect(listRes.status).toBe(200);
      const list = (await listRes.json()) as Array<{
        id: string;
        state: string;
        ended_at?: number;
      }>;
      const row = list.find((item) => item.id === processId);
      expect(row).toBeDefined();
      expect(row?.state).toBe("EXITED");
      expect(typeof row?.ended_at).toBe("number");
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("marks active process as exited when pid is missing on exit request", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";
    await createProcessTestAgent(app, cookie, "test-agent");

    const processId = randomUUID();
    const createProcessRes = await app.request(
      "http://localhost/api/processes",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          id: processId,
          agentName: "test-agent",
          cmd: "sleep 30",
          cwd: dataDir,
          pid: 999_999_999,
          state: "RUNNING",
          startedAt: Date.now(),
        }),
      },
    );
    expect(createProcessRes.status).toBe(201);

    const exitRes = await app.request(
      `http://localhost/api/processes/${processId}`,
      {
        method: "DELETE",
        headers: { cookie },
      },
    );
    expect(exitRes.status).toBe(200);
    const body = (await exitRes.json()) as {
      ok: boolean;
      signaled: boolean;
      markedExited: boolean;
    };
    expect(body.ok).toBe(true);
    expect(body.signaled).toBe(false);
    expect(body.markedExited).toBe(true);

    const listRes = await app.request("http://localhost/api/processes", {
      headers: { cookie },
    });
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as Array<{
      id: string;
      state: string;
      ended_at?: number;
    }>;
    const row = list.find((item) => item.id === processId);
    expect(row).toBeDefined();
    expect(row?.state).toBe("EXITED");
    expect(typeof row?.ended_at).toBe("number");

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("clears only exited processes when scope=exited", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";
    await createProcessTestAgent(app, cookie, "test-agent");

    const runningId = randomUUID();
    const exitedId = randomUUID();
    const completedId = randomUUID();
    const now = Date.now();

    const createRunningRes = await app.request(
      "http://localhost/api/processes",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          id: runningId,
          agentName: "test-agent",
          cmd: "sleep 30",
          cwd: dataDir,
          pid: null,
          state: "RUNNING",
          startedAt: now,
        }),
      },
    );
    expect(createRunningRes.status).toBe(201);

    const createExitedRes = await app.request(
      "http://localhost/api/processes",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          id: exitedId,
          agentName: "test-agent",
          cmd: "echo done",
          cwd: dataDir,
          pid: null,
          state: "EXITED",
          startedAt: now - 2000,
          endedAt: now - 1000,
        }),
      },
    );
    expect(createExitedRes.status).toBe(201);

    const createCompletedRes = await app.request(
      "http://localhost/api/processes",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          id: completedId,
          agentName: "test-agent",
          cmd: "echo complete",
          cwd: dataDir,
          pid: null,
          state: "COMPLETED",
          startedAt: now - 2000,
          endedAt: now - 1000,
        }),
      },
    );
    expect(createCompletedRes.status).toBe(201);

    const clearRes = await app.request(
      "http://localhost/api/processes?scope=exited",
      {
        method: "DELETE",
        headers: { cookie },
      },
    );
    expect(clearRes.status).toBe(200);
    const clearBody = (await clearRes.json()) as {
      ok: boolean;
      scope: string;
      clearedCount: number;
      terminatedCount: number;
    };
    expect(clearBody.ok).toBe(true);
    expect(clearBody.scope).toBe("exited");
    expect(clearBody.clearedCount).toBe(2);
    expect(clearBody.terminatedCount).toBe(0);

    const listRes = await app.request("http://localhost/api/processes", {
      headers: { cookie },
    });
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as Array<{ id: string; state: string }>;
    expect(list.map((row) => row.id)).toContain(runningId);
    expect(list.map((row) => row.id)).not.toContain(exitedId);
    expect(list.map((row) => row.id)).not.toContain(completedId);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("stores and retrieves separate recent/full channel memory records", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });
    const runnerHeaders = {
      "content-type": "application/json",
      "x-orgops-runner-token": "test-token",
    };
    db.exec(`
      INSERT INTO events(id,type,payload_json,source,channel_id,status,created_at)
      VALUES
        ('evt-2','message.created','{}','human:admin','chan-1','DELIVERED',2000),
        ('evt-3','message.created','{}','human:admin','chan-1','DELIVERED',3000)
    `);

    const putRecentRes = await app.request("http://localhost/api/memory/channel/recent", {
      method: "PUT",
      headers: runnerHeaders,
      body: JSON.stringify({
        agentName: "memory-agent",
        channelId: "chan-1",
        summaryText: "recent summary",
        windowStartAt: 1000,
        lastProcessedAt: 2000,
        lastProcessedEventId: "evt-2",
      }),
    });
    expect(putRecentRes.status).toBe(200);
    const putRecentBody = (await putRecentRes.json()) as {
      record?: { summaryText?: string; windowStartAt?: number; version?: number };
    };
    expect(putRecentBody.record?.summaryText).toBe("recent summary");
    expect(putRecentBody.record?.windowStartAt).toBe(1000);
    expect(putRecentBody.record?.version).toBe(1);

    const putFullRes = await app.request("http://localhost/api/memory/channel/full", {
      method: "PUT",
      headers: runnerHeaders,
      body: JSON.stringify({
        agentName: "memory-agent",
        channelId: "chan-1",
        summaryText: "full summary",
        lastProcessedAt: 3000,
        lastProcessedEventId: "evt-3",
      }),
    });
    expect(putFullRes.status).toBe(200);
    const putFullBody = (await putFullRes.json()) as {
      record?: { summaryText?: string; windowStartAt?: number };
    };
    expect(putFullBody.record?.summaryText).toBe("full summary");
    expect(putFullBody.record?.windowStartAt).toBeUndefined();

    const getRecentRes = await app.request(
      "http://localhost/api/memory/channel/recent?agentName=memory-agent&channelId=chan-1",
      { headers: { "x-orgops-runner-token": "test-token" } },
    );
    expect(getRecentRes.status).toBe(200);
    const getRecentBody = (await getRecentRes.json()) as {
      record?: { summaryText?: string; lastProcessedEventId?: string };
    };
    expect(getRecentBody.record?.summaryText).toBe("recent summary");
    expect(getRecentBody.record?.lastProcessedEventId).toBe("evt-2");

    const listRecentRes = await app.request(
      "http://localhost/api/memory/channel/recent?agentName=memory-agent",
      { headers: { "x-orgops-runner-token": "test-token" } },
    );
    expect(listRecentRes.status).toBe(200);
    const listRecentBody = (await listRecentRes.json()) as {
      records?: Array<{ channelId: string }>;
    };
    expect(listRecentBody.records?.map((row) => row.channelId)).toEqual(["chan-1"]);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("stores cross-channel memory and enforces expectedVersion conflict", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });
    const runnerHeaders = {
      "content-type": "application/json",
      "x-orgops-runner-token": "test-token",
    };

    const putRes = await app.request("http://localhost/api/memory/cross/full", {
      method: "PUT",
      headers: runnerHeaders,
      body: JSON.stringify({
        agentName: "memory-agent",
        summaryText: "global summary",
        lastProcessedAt: 5000,
        inputSignature: "signature-v1",
      }),
    });
    expect(putRes.status).toBe(200);
    const putBody = (await putRes.json()) as { record?: { version?: number } };
    expect(putBody.record?.version).toBe(1);

    const createOnlyConflictRes = await app.request(
      "http://localhost/api/memory/cross/full",
      {
        method: "PUT",
        headers: runnerHeaders,
        body: JSON.stringify({
          agentName: "memory-agent",
          summaryText: "duplicate initial summary",
          lastProcessedAt: 5500,
          inputSignature: "signature-v2",
          expectedVersion: null,
        }),
      },
    );
    expect(createOnlyConflictRes.status).toBe(409);

    const conflictRes = await app.request("http://localhost/api/memory/cross/full", {
      method: "PUT",
      headers: runnerHeaders,
      body: JSON.stringify({
        agentName: "memory-agent",
        summaryText: "stale update",
        lastProcessedAt: 6000,
        inputSignature: "signature-v2",
        expectedVersion: 0,
      }),
    });
    expect(conflictRes.status).toBe(409);

    const getRes = await app.request(
      "http://localhost/api/memory/cross/full?agentName=memory-agent",
      { headers: { "x-orgops-runner-token": "test-token" } },
    );
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      record?: {
        summaryText?: string;
        lastProcessedAt?: number;
        version?: number;
        channelWatermarks?: Record<string, unknown>;
        pendingDeltaText?: string;
        pendingWatermarks?: Record<string, unknown>;
      };
    };
    expect(getBody.record?.summaryText).toBe("global summary");
    expect(getBody.record?.lastProcessedAt).toBe(5000);
    expect(getBody.record?.version).toBe(1);
    expect(getBody.record?.channelWatermarks).toEqual({});
    expect(getBody.record?.pendingDeltaText).toBe("");
    expect(getBody.record?.pendingWatermarks).toEqual({});

    const checkpointRes = await app.request("http://localhost/api/memory/cross/full", {
      method: "PUT",
      headers: runnerHeaders,
      body: JSON.stringify({
        agentName: "memory-agent",
        summaryText: "global summary",
        lastProcessedAt: 5100,
        inputSignature: "in-progress:abc",
        channelWatermarks: { "chan-1": { version: 1, lastProcessedAt: 5000, summaryHash: "h1" } },
        pendingDeltaText: "delta from chan-2",
        pendingWatermarks: { "chan-2": { version: 2, lastProcessedAt: 5100, summaryHash: "h2" } },
        expectedVersion: 1,
      }),
    });
    expect(checkpointRes.status).toBe(200);
    const checkpointBody = (await checkpointRes.json()) as {
      record?: {
        version?: number;
        channelWatermarks?: Record<string, unknown>;
        pendingDeltaText?: string;
        pendingWatermarks?: Record<string, unknown>;
      };
    };
    expect(checkpointBody.record?.version).toBe(2);
    expect(checkpointBody.record?.channelWatermarks).toEqual({
      "chan-1": { version: 1, lastProcessedAt: 5000, summaryHash: "h1" },
    });
    expect(checkpointBody.record?.pendingDeltaText).toBe("delta from chan-2");
    expect(checkpointBody.record?.pendingWatermarks).toEqual({
      "chan-2": { version: 2, lastProcessedAt: 5100, summaryHash: "h2" },
    });

    // Updating summaryText without passing watermark fields preserves existing incremental state.
    const preserveRes = await app.request("http://localhost/api/memory/cross/full", {
      method: "PUT",
      headers: runnerHeaders,
      body: JSON.stringify({
        agentName: "memory-agent",
        summaryText: "manually edited summary",
        lastProcessedAt: 5100,
        inputSignature: "in-progress:abc",
        expectedVersion: 2,
      }),
    });
    expect(preserveRes.status).toBe(200);
    const preserveBody = (await preserveRes.json()) as {
      record?: {
        summaryText?: string;
        channelWatermarks?: Record<string, unknown>;
        pendingDeltaText?: string;
        pendingWatermarks?: Record<string, unknown>;
      };
    };
    expect(preserveBody.record?.summaryText).toBe("manually edited summary");
    expect(preserveBody.record?.channelWatermarks).toEqual({
      "chan-1": { version: 1, lastProcessedAt: 5000, summaryHash: "h1" },
    });
    expect(preserveBody.record?.pendingDeltaText).toBe("delta from chan-2");
    expect(preserveBody.record?.pendingWatermarks).toEqual({
      "chan-2": { version: 2, lastProcessedAt: 5100, summaryHash: "h2" },
    });

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("compacts and clears one agent channel without deleting event history", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
    });
    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    const cookie = loginRes.headers.get("set-cookie") ?? "";
    const jsonHeaders = { "content-type": "application/json", cookie };
    expect(
      (
        await app.request("http://localhost/api/agents", {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({
            name: "context-agent",
            modelId: "openai:gpt-4o-mini",
            workspacePath: ".orgops-data/workspaces/context-agent",
          }),
        })
      ).status,
    ).toBe(201);
    const channelRes = await app.request("http://localhost/api/channels", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ name: "context-channel" }),
    });
    const channel = (await channelRes.json()) as { id: string };
    expect(
      (
        await app.request(
          `http://localhost/api/channels/${encodeURIComponent(channel.id)}/subscribe`,
          {
            method: "POST",
            headers: jsonHeaders,
            body: JSON.stringify({
              subscriberType: "AGENT",
              subscriberId: "context-agent",
            }),
          },
        )
      ).status,
    ).toBe(200);
    const oldEventRes = await app.request("http://localhost/api/events", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        type: "message.created",
        source: "human:admin",
        channelId: channel.id,
        payload: { text: "durable old history" },
      }),
    });
    const oldEvent = (await oldEventRes.json()) as { id: string; createdAt: number };

    const orm = createDrizzleDb(db);
    const now = Date.now();
    for (const table of [schema.channelMemoryRecent, schema.channelMemoryFull]) {
      orm.insert(table as any)
        .values({
          agent_name: "context-agent",
          channel_id: channel.id,
          summary_text: "stale channel memory",
          ...(table === schema.channelMemoryRecent ? { window_start_at: now - 1000 } : {}),
          last_processed_at: oldEvent.createdAt,
          last_processed_event_id: oldEvent.id,
          version: 1,
          created_at: now,
          updated_at: now,
        })
        .run();
    }
    orm.insert(schema.crossChannelMemoryFull)
      .values({
        agent_name: "context-agent",
        summary_text: "stale cross memory",
        last_processed_at: oldEvent.createdAt,
        last_processed_event_id: oldEvent.id,
        version: 1,
        created_at: now,
        updated_at: now,
      })
      .run();

    const compactBody = {
      channelId: channel.id,
      summary: "Private whole-channel runtime memory.",
      cutoffAt: oldEvent.createdAt,
      cutoffEventId: oldEvent.id,
      idempotencyKey: "compact-once",
    };
    const compactRes = await app.request(
      "http://localhost/api/agents/context-agent/context/compact",
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify(compactBody),
      },
    );
    expect(compactRes.status).toBe(201);
    const compactEvent = (await compactRes.json()) as { id: string; type: string };
    expect(compactEvent.type).toBe("agent.context.compacted");
    const duplicateCompactRes = await app.request(
      "http://localhost/api/agents/context-agent/context/compact",
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify(compactBody),
      },
    );
    expect(duplicateCompactRes.status).toBe(200);
    expect(((await duplicateCompactRes.json()) as { id: string }).id).toBe(
      compactEvent.id,
    );
    expect(
      orm
        .select()
        .from(schema.channelMemoryFull)
        .where(eq(schema.channelMemoryFull.agent_name, "context-agent"))
        .get(),
    ).toBeUndefined();
    expect(
      orm
        .select()
        .from(schema.crossChannelMemoryFull)
        .where(eq(schema.crossChannelMemoryFull.agent_name, "context-agent"))
        .get(),
    ).toBeUndefined();
    const staleMemoryWriteRes = await app.request(
      "http://localhost/api/memory/channel/full",
      {
        method: "PUT",
        headers: jsonHeaders,
        body: JSON.stringify({
          agentName: "context-agent",
          channelId: channel.id,
          summaryText: "in-flight stale result",
          lastProcessedAt: oldEvent.createdAt,
          expectedVersion: 1,
        }),
      },
    );
    expect(staleMemoryWriteRes.status).toBe(409);

    const clearRes = await app.request(
      "http://localhost/api/agents/context-agent/context/clear",
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ channelId: channel.id, reason: "new task" }),
      },
    );
    expect(clearRes.status).toBe(201);
    const staleCompactRes = await app.request(
      "http://localhost/api/agents/context-agent/context/compact",
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          ...compactBody,
          idempotencyKey: "stale-compact",
        }),
      },
    );
    expect(staleCompactRes.status).toBe(409);

    const historyRes = await app.request(
      `http://localhost/api/events?channelId=${encodeURIComponent(channel.id)}&order=asc&limit=20`,
      { headers: { cookie } },
    );
    const history = (await historyRes.json()) as Array<{ id: string; type: string }>;
    expect(history.map((event) => event.id)).toContain(oldEvent.id);
    expect(history.map((event) => event.type)).toEqual(
      expect.arrayContaining([
        "agent.context.compacted",
        "agent.context.cleared",
      ]),
    );

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("records a cancel request only for the agent's running turn", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });
    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    const jsonHeaders = {
      "content-type": "application/json",
      cookie: loginRes.headers.get("set-cookie") ?? "",
    };
    const runnerHeaders = { "content-type": "application/json", "x-orgops-runner-token": "test-token" };
    expect(
      (
        await app.request("http://localhost/api/agents", {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({
            name: "cancel-agent",
            modelId: "openai:gpt-4o-mini",
            workspacePath: ".orgops-data/workspaces/cancel-agent",
          }),
        })
      ).status,
    ).toBe(201);
    const channel = (await (
      await app.request("http://localhost/api/channels", {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ name: "cancel-channel" }),
      })
    ).json()) as { id: string };
    const cancel = () =>
      app.request("http://localhost/api/agents/cancel-agent/turns/cancel", {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ channelId: channel.id }),
      });
    expect((await cancel()).status).toBe(404);
    await app.request(`http://localhost/api/channels/${encodeURIComponent(channel.id)}/subscribe`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ subscriberType: "AGENT", subscriberId: "cancel-agent" }),
    });
    expect((await cancel()).status).toBe(409);
    const lifecycle = (type: string) =>
      app.request("http://localhost/api/events", {
        method: "POST",
        headers: runnerHeaders,
        body: JSON.stringify({
          type,
          source: "agent:cancel-agent",
          channelId: channel.id,
          payload: { triggerEventId: "trigger-1" },
        }),
      });
    expect((await lifecycle("agent.turn.started")).status).toBe(201);
    const first = await cancel();
    expect(first.status).toBe(202);
    const requested = (await first.json()) as { id: string; type: string; source: string; payload: unknown };
    expect(requested).toMatchObject({
      type: "agent.turn.cancel_requested",
      source: "human:admin",
      payload: { targetAgentName: "cancel-agent", triggerEventId: "trigger-1", requestedBy: "human:admin" },
    });
    // A second click on Stop returns the same request.
    expect(((await (await cancel()).json()) as { id: string }).id).toBe(requested.id);
    // The agent gets a pending receipt, which is what the runner socket wakes its runner for.
    const pendingStops = (await (
      await app.request(
        `http://localhost/api/events?agentName=cancel-agent&status=PENDING&channelId=${encodeURIComponent(channel.id)}&typePrefix=agent.turn.cancel_requested`,
        { headers: runnerHeaders },
      )
    ).json()) as Array<{ id: string }>;
    expect(pendingStops.map((event) => event.id)).toEqual([requested.id]);
    // The runner no longer polls for Stop requests.
    expect(
      (
        await app.request(
          `http://localhost/api/agents/cancel-agent/turns/cancel?channelId=${encodeURIComponent(channel.id)}&triggerEventId=trigger-1`,
          { headers: runnerHeaders },
        )
      ).status,
    ).not.toBe(200);
    expect((await lifecycle("agent.turn.completed")).status).toBe(201);
    expect((await cancel()).status).toBe(409);
    expect(
      (
        await app.request("http://localhost/api/agents/cancel-agent/turns/cancel", {
          method: "POST",
          headers: jsonHeaders,
          body: "{}",
        })
      ).status,
    ).toBe(400);
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("shows private channels only to owner and invited humans", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const adminLoginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(adminLoginRes.status).toBe(200);
    const adminCookie = adminLoginRes.headers.get("set-cookie") ?? "";

    const inviteRes = await app.request("http://localhost/api/humans/invite", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ username: "bob" }),
    });
    expect(inviteRes.status).toBe(201);
    const inviteBody = (await inviteRes.json()) as { temporaryPassword: string };

    const bobLoginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "bob",
        password: inviteBody.temporaryPassword,
      }),
    });
    expect(bobLoginRes.status).toBe(200);
    let bobCookie = bobLoginRes.headers.get("set-cookie") ?? "";
    const bobProfileRes = await app.request("http://localhost/api/auth/profile", {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: bobCookie },
      body: JSON.stringify({
        username: "bob",
        newPassword: "bob-password-123",
      }),
    });
    expect(bobProfileRes.status).toBe(200);
    bobCookie = bobProfileRes.headers.get("set-cookie") ?? bobCookie;

    const createPrivateChannelRes = await app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({
        name: "owner-private-channel",
        visibility: "PRIVATE",
      }),
    });
    expect(createPrivateChannelRes.status).toBe(201);
    const created = (await createPrivateChannelRes.json()) as { id: string };

    const bobBeforeInviteRes = await app.request("http://localhost/api/channels", {
      headers: { cookie: bobCookie },
    });
    expect(bobBeforeInviteRes.status).toBe(200);
    const bobBeforeInvite = (await bobBeforeInviteRes.json()) as Array<{ id: string }>;
    expect(bobBeforeInvite.some((channel) => channel.id === created.id)).toBe(false);

    const inviteBobToChannelRes = await app.request(
      `http://localhost/api/channels/${created.id}/subscribe`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: adminCookie },
        body: JSON.stringify({
          subscriberType: "HUMAN",
          subscriberId: "bob",
        }),
      },
    );
    expect(inviteBobToChannelRes.status).toBe(200);

    const bobAfterInviteRes = await app.request("http://localhost/api/channels", {
      headers: { cookie: bobCookie },
    });
    expect(bobAfterInviteRes.status).toBe(200);
    const bobAfterInvite = (await bobAfterInviteRes.json()) as Array<{ id: string }>;
    expect(bobAfterInvite.some((channel) => channel.id === created.id)).toBe(true);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("shows private channels to humans who inherit access through team membership", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const adminLoginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(adminLoginRes.status).toBe(200);
    const adminCookie = adminLoginRes.headers.get("set-cookie") ?? "";

    const inviteRes = await app.request("http://localhost/api/humans/invite", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ username: "dana" }),
    });
    expect(inviteRes.status).toBe(201);
    const inviteBody = (await inviteRes.json()) as { temporaryPassword: string };

    const danaLoginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "dana",
        password: inviteBody.temporaryPassword,
      }),
    });
    expect(danaLoginRes.status).toBe(200);
    let danaCookie = danaLoginRes.headers.get("set-cookie") ?? "";
    const danaProfileRes = await app.request("http://localhost/api/auth/profile", {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: danaCookie },
      body: JSON.stringify({
        username: "dana",
        newPassword: "dana-password-123",
      }),
    });
    expect(danaProfileRes.status).toBe(200);
    danaCookie = danaProfileRes.headers.get("set-cookie") ?? danaCookie;

    const createPrivateChannelRes = await app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({
        name: "team-private-channel",
        visibility: "PRIVATE",
      }),
    });
    expect(createPrivateChannelRes.status).toBe(201);
    const channel = (await createPrivateChannelRes.json()) as { id: string };

    const danaBeforeTeamRes = await app.request("http://localhost/api/channels", {
      headers: { cookie: danaCookie },
    });
    expect(danaBeforeTeamRes.status).toBe(200);
    const danaBeforeTeam = (await danaBeforeTeamRes.json()) as Array<{ id: string }>;
    expect(danaBeforeTeam.some((row) => row.id === channel.id)).toBe(false);

    const createTeamRes = await app.request("http://localhost/api/teams", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ name: "Ops Team Visibility" }),
    });
    expect(createTeamRes.status).toBe(201);
    const team = (await createTeamRes.json()) as { id: string };
    const addAdminToTeamRes = await app.request(
      `http://localhost/api/teams/${encodeURIComponent(team.id)}/members`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: adminCookie },
        body: JSON.stringify({ memberType: "HUMAN", memberId: "admin" }),
      },
    );
    expect(addAdminToTeamRes.status).toBe(200);

    const addTeamMemberRes = await app.request(
      `http://localhost/api/teams/${team.id}/members`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: adminCookie },
        body: JSON.stringify({ memberType: "HUMAN", memberId: "dana" }),
      },
    );
    expect(addTeamMemberRes.status).toBe(200);

    const subscribeTeamRes = await app.request(
      `http://localhost/api/channels/${channel.id}/subscribe`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: adminCookie },
        body: JSON.stringify({
          subscriberType: "TEAM",
          subscriberId: team.id,
        }),
      },
    );
    expect(subscribeTeamRes.status).toBe(200);

    const danaAfterTeamRes = await app.request("http://localhost/api/channels", {
      headers: { cookie: danaCookie },
    });
    expect(danaAfterTeamRes.status).toBe(200);
    const danaAfterTeam = (await danaAfterTeamRes.json()) as Array<{ id: string }>;
    expect(danaAfterTeam.some((row) => row.id === channel.id)).toBe(true);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("shares a private channel as read-only for a human viewer", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const adminLoginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(adminLoginRes.status).toBe(200);
    const adminCookie = adminLoginRes.headers.get("set-cookie") ?? "";

    const inviteRes = await app.request("http://localhost/api/humans/invite", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ username: "viewer" }),
    });
    expect(inviteRes.status).toBe(201);
    const inviteBody = (await inviteRes.json()) as { temporaryPassword: string };

    const viewerLoginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "viewer",
        password: inviteBody.temporaryPassword,
      }),
    });
    expect(viewerLoginRes.status).toBe(200);
    let viewerCookie = viewerLoginRes.headers.get("set-cookie") ?? "";
    const viewerProfileRes = await app.request("http://localhost/api/auth/profile", {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: viewerCookie },
      body: JSON.stringify({
        username: "viewer",
        newPassword: "viewer-password-123",
      }),
    });
    expect(viewerProfileRes.status).toBe(200);
    viewerCookie = viewerProfileRes.headers.get("set-cookie") ?? viewerCookie;

    const createPrivateChannelRes = await app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({
        name: "readonly-shared-channel",
        visibility: "PRIVATE",
      }),
    });
    expect(createPrivateChannelRes.status).toBe(201);
    const created = (await createPrivateChannelRes.json()) as { id: string };

    const viewerBeforeShareRes = await app.request("http://localhost/api/channels", {
      headers: { cookie: viewerCookie },
    });
    expect(viewerBeforeShareRes.status).toBe(200);
    const viewerBeforeShare = (await viewerBeforeShareRes.json()) as Array<{ id: string }>;
    expect(viewerBeforeShare.some((channel) => channel.id === created.id)).toBe(false);

    const shareRes = await app.request(
      `http://localhost/api/channels/${created.id}/share`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: adminCookie },
        body: JSON.stringify({
          viewerType: "HUMAN",
          viewerId: "viewer",
        }),
      },
    );
    expect(shareRes.status).toBe(200);

    const viewerAfterShareRes = await app.request("http://localhost/api/channels", {
      headers: { cookie: viewerCookie },
    });
    expect(viewerAfterShareRes.status).toBe(200);
    const viewerAfterShare = (await viewerAfterShareRes.json()) as Array<{
      id: string;
      canPost?: boolean;
      canManage?: boolean;
      shares?: Array<{ viewerType: string; viewerId: string }>;
    }>;
    const visibleShared = viewerAfterShare.find((channel) => channel.id === created.id);
    expect(visibleShared).toBeTruthy();
    expect(visibleShared?.canPost).toBe(false);
    expect(visibleShared?.canManage).toBe(false);
    expect(visibleShared?.shares).toEqual([{ viewerType: "HUMAN", viewerId: "viewer" }]);

    const viewerPostRes = await app.request("http://localhost/api/events", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: viewerCookie },
      body: JSON.stringify({
        type: "message.created",
        payload: { text: "should fail" },
        source: "human:viewer",
        channelId: created.id,
      }),
    });
    expect(viewerPostRes.status).toBe(403);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("claims share links by authenticating then auto-adding human viewer", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const adminLoginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(adminLoginRes.status).toBe(200);
    const adminCookie = adminLoginRes.headers.get("set-cookie") ?? "";

    const inviteRes = await app.request("http://localhost/api/humans/invite", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ username: "boris" }),
    });
    expect(inviteRes.status).toBe(201);
    const inviteBody = (await inviteRes.json()) as { temporaryPassword: string };

    const borisLoginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "boris",
        password: inviteBody.temporaryPassword,
      }),
    });
    expect(borisLoginRes.status).toBe(200);
    let borisCookie = borisLoginRes.headers.get("set-cookie") ?? "";
    const borisProfileRes = await app.request("http://localhost/api/auth/profile", {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: borisCookie },
      body: JSON.stringify({
        username: "boris",
        newPassword: "boris-password-123",
      }),
    });
    expect(borisProfileRes.status).toBe(200);
    borisCookie = borisProfileRes.headers.get("set-cookie") ?? borisCookie;

    const createChannelRes = await app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({
        name: "share-link-channel",
        visibility: "PRIVATE",
      }),
    });
    expect(createChannelRes.status).toBe(201);
    const channel = (await createChannelRes.json()) as { id: string };

    const createShareLinkRes = await app.request(
      `http://localhost/api/channels/${channel.id}/share-link`,
      {
        method: "POST",
        headers: { cookie: adminCookie },
      },
    );
    expect(createShareLinkRes.status).toBe(200);
    const shareLink = (await createShareLinkRes.json()) as { token: string; channelId: string };
    expect(shareLink.channelId).toBe(channel.id);
    expect(typeof shareLink.token).toBe("string");
    expect(shareLink.token.length).toBeGreaterThan(10);

    const unauthClaimRes = await app.request(
      `http://localhost/api/channel-share-links/${shareLink.token}/claim`,
      {
        method: "POST",
      },
    );
    expect(unauthClaimRes.status).toBe(401);

    const borisBeforeClaimRes = await app.request("http://localhost/api/channels", {
      headers: { cookie: borisCookie },
    });
    expect(borisBeforeClaimRes.status).toBe(200);
    const borisBeforeClaim = (await borisBeforeClaimRes.json()) as Array<{ id: string }>;
    expect(borisBeforeClaim.some((entry) => entry.id === channel.id)).toBe(false);

    const claimRes = await app.request(
      `http://localhost/api/channel-share-links/${shareLink.token}/claim`,
      {
        method: "POST",
        headers: { cookie: borisCookie },
      },
    );
    expect(claimRes.status).toBe(200);
    const claimBody = (await claimRes.json()) as { channelId: string };
    expect(claimBody.channelId).toBe(channel.id);

    const borisAfterClaimRes = await app.request("http://localhost/api/channels", {
      headers: { cookie: borisCookie },
    });
    expect(borisAfterClaimRes.status).toBe(200);
    const borisAfterClaim = (await borisAfterClaimRes.json()) as Array<{
      id: string;
      canPost?: boolean;
      shares?: Array<{ viewerType: string; viewerId: string }>;
    }>;
    const claimedChannel = borisAfterClaim.find((entry) => entry.id === channel.id);
    expect(claimedChannel).toBeTruthy();
    expect(claimedChannel?.canPost).toBe(false);
    expect(claimedChannel?.shares).toEqual([{ viewerType: "HUMAN", viewerId: "boris" }]);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("returns current user's team memberships from /api/teams/me", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const adminLoginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(adminLoginRes.status).toBe(200);
    const adminCookie = adminLoginRes.headers.get("set-cookie") ?? "";

    const inviteRes = await app.request("http://localhost/api/humans/invite", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ username: "erin" }),
    });
    expect(inviteRes.status).toBe(201);
    const inviteBody = (await inviteRes.json()) as { temporaryPassword: string };

    const erinLoginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "erin",
        password: inviteBody.temporaryPassword,
      }),
    });
    expect(erinLoginRes.status).toBe(200);
    let erinCookie = erinLoginRes.headers.get("set-cookie") ?? "";
    const erinProfileRes = await app.request("http://localhost/api/auth/profile", {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: erinCookie },
      body: JSON.stringify({
        username: "erin",
        newPassword: "erin-password-123",
      }),
    });
    expect(erinProfileRes.status).toBe(200);
    erinCookie = erinProfileRes.headers.get("set-cookie") ?? erinCookie;

    const createTeamRes = await app.request("http://localhost/api/teams", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ name: "User Team Endpoint" }),
    });
    expect(createTeamRes.status).toBe(201);
    const team = (await createTeamRes.json()) as { id: string };

    const addMemberRes = await app.request(`http://localhost/api/teams/${team.id}/members`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ memberType: "HUMAN", memberId: "erin" }),
    });
    expect(addMemberRes.status).toBe(200);

    const myTeamsRes = await app.request("http://localhost/api/teams/me", {
      headers: { cookie: erinCookie },
    });
    expect(myTeamsRes.status).toBe(200);
    const myTeams = (await myTeamsRes.json()) as Array<{ id: string; name: string }>;
    expect(myTeams.some((row) => row.id === team.id)).toBe(true);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("creates human-agent direct channels as private by default", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createAgentRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "dm-private-agent",
        modelId: "openai:gpt-4o-mini",
        workspacePath: ".orgops-data/workspaces/dm-private-agent",
      }),
    });
    expect(createAgentRes.status).toBe(201);

    const directRes = await app.request("http://localhost/api/channels/direct/human-agent", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ agentName: "dm-private-agent" }),
    });
    expect(directRes.status).toBe(201);
    const direct = (await directRes.json()) as { id: string };

    const channelsRes = await app.request("http://localhost/api/channels", {
      headers: { cookie },
    });
    expect(channelsRes.status).toBe(200);
    const channels = (await channelsRes.json()) as Array<{
      id: string;
      visibility?: string;
    }>;
    expect(channels.find((channel) => channel.id === direct.id)?.visibility).toBe("PRIVATE");

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("limits private agent discoverability to owner and humans sharing a channel", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const adminLoginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(adminLoginRes.status).toBe(200);
    const adminCookie = adminLoginRes.headers.get("set-cookie") ?? "";

    const createPrivateAgentRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({
        name: "owner-private-agent",
        modelId: "openai:gpt-4o-mini",
        workspacePath: ".orgops-data/workspaces/owner-private-agent",
        visibility: "PRIVATE",
      }),
    });
    expect(createPrivateAgentRes.status).toBe(201);

    const inviteRes = await app.request("http://localhost/api/humans/invite", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ username: "charlie" }),
    });
    expect(inviteRes.status).toBe(201);
    const inviteBody = (await inviteRes.json()) as { temporaryPassword: string };

    const charlieLoginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "charlie",
        password: inviteBody.temporaryPassword,
      }),
    });
    expect(charlieLoginRes.status).toBe(200);
    let charlieCookie = charlieLoginRes.headers.get("set-cookie") ?? "";
    const charlieProfileRes = await app.request("http://localhost/api/auth/profile", {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: charlieCookie },
      body: JSON.stringify({
        username: "charlie",
        newPassword: "charlie-password-123",
      }),
    });
    expect(charlieProfileRes.status).toBe(200);
    charlieCookie = charlieProfileRes.headers.get("set-cookie") ?? charlieCookie;

    const charlieBeforeShareRes = await app.request("http://localhost/api/agents", {
      headers: { cookie: charlieCookie },
    });
    expect(charlieBeforeShareRes.status).toBe(200);
    const charlieBeforeShare = (await charlieBeforeShareRes.json()) as Array<{ name: string }>;
    expect(charlieBeforeShare.some((agent) => agent.name === "owner-private-agent")).toBe(false);

    const createChannelRes = await app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({
        name: "shared-visibility-channel",
        visibility: "PRIVATE",
      }),
    });
    expect(createChannelRes.status).toBe(201);
    const channel = (await createChannelRes.json()) as { id: string };

    const addPrivateAgentRes = await app.request(
      `http://localhost/api/channels/${channel.id}/subscribe`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: adminCookie },
        body: JSON.stringify({
          subscriberType: "AGENT",
          subscriberId: "owner-private-agent",
        }),
      },
    );
    expect(addPrivateAgentRes.status).toBe(200);
    const addCharlieRes = await app.request(
      `http://localhost/api/channels/${channel.id}/subscribe`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: adminCookie },
        body: JSON.stringify({
          subscriberType: "HUMAN",
          subscriberId: "charlie",
        }),
      },
    );
    expect(addCharlieRes.status).toBe(200);

    const charlieAfterShareRes = await app.request("http://localhost/api/agents", {
      headers: { cookie: charlieCookie },
    });
    expect(charlieAfterShareRes.status).toBe(200);
    const charlieAfterShare = (await charlieAfterShareRes.json()) as Array<{ name: string }>;
    expect(charlieAfterShare.some((agent) => agent.name === "owner-private-agent")).toBe(true);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("creates a private agent owned by a different human when ownerHumanId is provided", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const orm = createDrizzleDb(db);
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const adminLoginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(adminLoginRes.status).toBe(200);
    const adminCookie = adminLoginRes.headers.get("set-cookie") ?? "";

    const inviteRes = await app.request("http://localhost/api/humans/invite", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ username: "delegated-owner", tempPassword: "owner-temp-pass-1" }),
    });
    expect(inviteRes.status).toBe(201);
    const invited = (await inviteRes.json()) as { id: string; temporaryPassword: string };
    expect(invited.id).toBeTruthy();
    expect(invited.temporaryPassword).toBe("owner-temp-pass-1");

    const createPrivateRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({
        name: "delegated-private-agent",
        modelId: "openai:gpt-4o-mini",
        workspacePath: ".orgops-data/workspaces/delegated-private-agent",
        visibility: "PRIVATE",
        ownerHumanId: invited.id,
      }),
    });
    expect(createPrivateRes.status).toBe(201);

    const row = orm
      .select({
        visibility: schema.agents.visibility,
        ownerHumanId: schema.agents.owner_human_id,
      })
      .from(schema.agents)
      .where(eq(schema.agents.name, "delegated-private-agent"))
      .get() as { visibility: string; ownerHumanId: string | null } | undefined;
    expect(row?.visibility).toBe("PRIVATE");
    expect(row?.ownerHumanId).toBe(invited.id);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("allows private agent discoverability through team-linked channels", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const adminLoginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(adminLoginRes.status).toBe(200);
    const adminCookie = adminLoginRes.headers.get("set-cookie") ?? "";

    const createPrivateAgentRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({
        name: "team-private-agent",
        modelId: "openai:gpt-4o-mini",
        workspacePath: ".orgops-data/workspaces/team-private-agent",
        visibility: "PRIVATE",
      }),
    });
    expect(createPrivateAgentRes.status).toBe(201);

    const inviteRes = await app.request("http://localhost/api/humans/invite", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ username: "frank" }),
    });
    expect(inviteRes.status).toBe(201);
    const inviteBody = (await inviteRes.json()) as { temporaryPassword: string };

    const frankLoginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "frank",
        password: inviteBody.temporaryPassword,
      }),
    });
    expect(frankLoginRes.status).toBe(200);
    let frankCookie = frankLoginRes.headers.get("set-cookie") ?? "";
    const frankProfileRes = await app.request("http://localhost/api/auth/profile", {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: frankCookie },
      body: JSON.stringify({
        username: "frank",
        newPassword: "frank-password-123",
      }),
    });
    expect(frankProfileRes.status).toBe(200);
    frankCookie = frankProfileRes.headers.get("set-cookie") ?? frankCookie;

    const createPrivateChannelRes = await app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({
        name: "team-shared-agent-channel",
        visibility: "PRIVATE",
      }),
    });
    expect(createPrivateChannelRes.status).toBe(201);
    const channel = (await createPrivateChannelRes.json()) as { id: string };

    const createTeamRes = await app.request("http://localhost/api/teams", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ name: "Agent visibility team" }),
    });
    expect(createTeamRes.status).toBe(201);
    const team = (await createTeamRes.json()) as { id: string };

    const addTeamMemberRes = await app.request(`http://localhost/api/teams/${team.id}/members`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ memberType: "HUMAN", memberId: "frank" }),
    });
    expect(addTeamMemberRes.status).toBe(200);

    const addTeamToChannelRes = await app.request(
      `http://localhost/api/channels/${channel.id}/subscribe`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: adminCookie },
        body: JSON.stringify({
          subscriberType: "TEAM",
          subscriberId: team.id,
        }),
      },
    );
    expect(addTeamToChannelRes.status).toBe(200);

    const addPrivateAgentRes = await app.request(
      `http://localhost/api/channels/${channel.id}/subscribe`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: adminCookie },
        body: JSON.stringify({
          subscriberType: "AGENT",
          subscriberId: "team-private-agent",
        }),
      },
    );
    expect(addPrivateAgentRes.status).toBe(200);

    const frankAgentsRes = await app.request("http://localhost/api/agents", {
      headers: { cookie: frankCookie },
    });
    expect(frankAgentsRes.status).toBe(200);
    const frankAgents = (await frankAgentsRes.json()) as Array<{ name: string }>;
    expect(frankAgents.some((agent) => agent.name === "team-private-agent")).toBe(true);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("creates, authenticates, and revokes integration API keys", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const unauthorized = await app.request("http://localhost/api/integration-keys");
    expect(unauthorized.status).toBe(401);

    const runnerList = await app.request("http://localhost/api/integration-keys", {
      headers: { "x-orgops-runner-token": "test-token" },
    });
    expect(runnerList.status).toBe(403);

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const missingAgent = await app.request("http://localhost/api/integration-keys", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "acme-invoicing", agentName: "missing-agent" }),
    });
    expect(missingAgent.status).toBe(404);

    const createAgentRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "invoice-receiver",
        modelId: "openai:gpt-4o-mini",
        workspacePath: ".orgops-data/workspaces/invoice-receiver",
      }),
    });
    expect(createAgentRes.status).toBe(201);

    const missingName = await app.request("http://localhost/api/integration-keys", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ agentName: "invoice-receiver" }),
    });
    expect(missingName.status).toBe(400);

    const createKeyRes = await app.request("http://localhost/api/integration-keys", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "acme-invoicing",
        agentName: "invoice-receiver",
      }),
    });
    expect(createKeyRes.status).toBe(201);
    const created = (await createKeyRes.json()) as {
      id: string;
      name: string;
      agentName: string;
      tokenPrefix: string;
      token: string;
      tokenHash?: string;
      lastUsedAt: number | null;
      revokedAt: number | null;
    };
    expect(created.name).toBe("acme-invoicing");
    expect(created.agentName).toBe("invoice-receiver");
    expect(created.token.startsWith("org_sk_")).toBe(true);
    expect(created.tokenPrefix).toBe(created.token.slice(0, 12));
    expect(created.tokenHash).toBeUndefined();
    expect(created.lastUsedAt).toBeNull();
    expect(created.revokedAt).toBeNull();

    const listRes = await app.request("http://localhost/api/integration-keys", {
      headers: { cookie },
    });
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as Array<{
      id: string;
      token?: string;
      tokenHash?: string;
      tokenPrefix: string;
    }>;
    expect(listed).toHaveLength(1);
    expect(listed[0].id).toBe(created.id);
    expect(listed[0].token).toBeUndefined();
    expect(listed[0].tokenHash).toBeUndefined();
    expect(listed[0].tokenPrefix).toBe(created.tokenPrefix);

    const meRes = await app.request("http://localhost/v1/me", {
      headers: { authorization: `Bearer ${created.token}` },
    });
    expect(meRes.status).toBe(200);
    const meBody = (await meRes.json()) as { id: string; name: string; agentName: string };
    expect(meBody).toEqual({
      id: created.id,
      name: "acme-invoicing",
      agentName: "invoice-receiver",
    });

    const listedAfterUse = (await (
      await app.request("http://localhost/api/integration-keys", { headers: { cookie } })
    ).json()) as Array<{ lastUsedAt: number | null }>;
    expect(typeof listedAfterUse[0].lastUsedAt).toBe("number");

    const badToken = await app.request("http://localhost/v1/me", {
      headers: { authorization: "Bearer org_sk_deadbeef" },
    });
    expect(badToken.status).toBe(401);

    const runnerCreate = await app.request("http://localhost/api/integration-keys", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-orgops-runner-token": "test-token",
        "x-orgops-agent-name": "invoice-receiver",
      },
      body: JSON.stringify({
        name: "runner-key",
        agentName: "invoice-receiver",
      }),
    });
    expect(runnerCreate.status).toBe(201);
    const runnerCreated = (await runnerCreate.json()) as {
      agentName: string;
      token: string;
      tokenHash?: string;
    };
    expect(runnerCreated.agentName).toBe("invoice-receiver");
    expect(runnerCreated.token.startsWith("org_sk_")).toBe(true);
    expect(runnerCreated.tokenHash).toBeUndefined();

    const runnerMeRes = await app.request("http://localhost/v1/me", {
      headers: { authorization: `Bearer ${runnerCreated.token}` },
    });
    expect(runnerMeRes.status).toBe(200);

    const revokeRes = await app.request(
      `http://localhost/api/integration-keys/${created.id}/revoke`,
      { method: "POST", headers: { cookie } },
    );
    expect(revokeRes.status).toBe(200);
    const revoked = (await revokeRes.json()) as { revokedAt: number | null };
    expect(typeof revoked.revokedAt).toBe("number");

    const meAfterRevoke = await app.request("http://localhost/v1/me", {
      headers: { authorization: `Bearer ${created.token}` },
    });
    expect(meAfterRevoke.status).toBe(401);

    const missingRevoke = await app.request(
      "http://localhost/api/integration-keys/missing/revoke",
      { method: "POST", headers: { cookie } },
    );
    expect(missingRevoke.status).toBe(404);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("creates embed conversations and waits for chat completions", async () => {
    const previousTimeout = process.env.ORGOPS_EMBED_TURN_TIMEOUT_MS;
    process.env.ORGOPS_EMBED_TURN_TIMEOUT_MS = "2000";
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });
    const orm = createDrizzleDb(db);

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    const cookie = loginRes.headers.get("set-cookie") ?? "";
    await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "invoice-receiver",
        modelId: "openai:gpt-4o-mini",
        workspacePath: ".orgops-data/workspaces/invoice-receiver",
      }),
    });
    const keyRes = await app.request("http://localhost/api/integration-keys", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "acme-invoicing",
        agentName: "invoice-receiver",
      }),
    });
    const key = (await keyRes.json()) as { token: string };
    const auth = { authorization: `Bearer ${key.token}`, "content-type": "application/json" };

    const missingConv = await app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        model: "invoice-receiver",
        messages: [{ role: "user", content: "hello" }],
      }),
    });
    expect(missingConv.status).toBe(400);

    const createConv = await app.request("http://localhost/v1/conversations", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        idempotency_key: "invoice:INV-1042",
        metadata: { invoiceId: "INV-1042" },
      }),
    });
    expect(createConv.status).toBe(201);
    const conversation = (await createConv.json()) as {
      id: string;
      agent: string;
      metadata: { invoiceId?: string };
    };
    expect(conversation.id.startsWith("conv_")).toBe(true);
    expect(conversation.agent).toBe("invoice-receiver");
    expect(conversation.metadata.invoiceId).toBe("INV-1042");

    const replay = await app.request("http://localhost/v1/conversations", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ idempotency_key: "invoice:INV-1042" }),
    });
    expect(replay.status).toBe(200);
    const replayed = (await replay.json()) as { id: string };
    expect(replayed.id).toBe(conversation.id);

    const unknownConv = await app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        conversation: "conv_missing",
        messages: [{ role: "user", content: "hello" }],
      }),
    });
    expect(unknownConv.status).toBe(404);

    const stored = orm
      .select({ channelId: schema.embedConversations.channel_id })
      .from(schema.embedConversations)
      .where(eq(schema.embedConversations.id, conversation.id))
      .get() as { channelId: string };

    const uploadBody = new FormData();
    uploadBody.append(
      "file",
      new File([new Uint8Array([137, 80, 78, 71])], "invoice.png", {
        type: "image/png",
      }),
    );
    const uploadRes = await app.request("http://localhost/api/files", {
      method: "POST",
      headers: { cookie },
      body: uploadBody,
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as { id: string };
    expect(uploaded.id.length).toBeGreaterThan(0);

    const pending = app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        model: "invoice-receiver",
        conversation: conversation.id,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Extract the vendor" },
              { type: "image_url", image_url: { url: `orgops://file/${uploaded.id}` } },
            ],
          },
        ],
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 80));

    const triggerEvent = orm
      .select({ payload: schema.events.payload_json })
      .from(schema.events)
      .where(
        and(
          eq(schema.events.channel_id, stored.channelId),
          eq(schema.events.type, "message.created"),
          eq(schema.events.source, "integration:acme-invoicing"),
        ),
      )
      .get() as { payload: string };
    const triggerPayload = JSON.parse(triggerEvent.payload) as {
      text?: string;
      attachments?: Array<{ fileId?: string; name?: string; mime?: string }>;
    };
    expect(triggerPayload.text).toBe("Extract the vendor");
    expect(triggerPayload.attachments?.[0]?.fileId).toBe(uploaded.id);
    expect(triggerPayload.attachments?.[0]?.name).toBe("invoice.png");
    expect(triggerPayload.attachments?.[0]?.mime).toBe("image/png");

    const agentReply = await app.request("http://localhost/api/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-orgops-runner-token": "test-token",
      },
      body: JSON.stringify({
        type: "message.created",
        source: "agent:invoice-receiver",
        channelId: stored.channelId,
        payload: { text: "Vendor is Acme" },
      }),
    });
    expect(agentReply.status).toBe(201);
    const completionRes = await pending;
    expect(completionRes.status).toBe(200);
    const completion = (await completionRes.json()) as {
      object: string;
      model: string;
      choices: Array<{ message: { role: string; content: string } }>;
    };
    expect(completion.object).toBe("chat.completion");
    expect(completion.model).toBe("invoice-receiver");
    expect(completion.choices[0].message).toEqual({
      role: "assistant",
      content: "Vendor is Acme",
    });

    if (previousTimeout === undefined) delete process.env.ORGOPS_EMBED_TURN_TIMEOUT_MS;
    else process.env.ORGOPS_EMBED_TURN_TIMEOUT_MS = previousTimeout;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("creates wrapped agent invites and enforces scoped runner tokens", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
      runnerApiUrl: "http://localhost:8787",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";
    const meRes = await app.request("http://localhost/api/auth/me", {
      headers: { cookie },
    });
    expect(meRes.status).toBe(200);
    const me = (await meRes.json()) as { id?: string | null };
    expect(typeof me.id).toBe("string");

    const createInviteRes = await app.request("http://orgops.exe.xyz/api/agent-invites", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        agentName: "claude-bridge",
        visibility: "PRIVATE",
        channelIds: [],
      }),
    });
    expect(createInviteRes.status).toBe(201);
    const invite = (await createInviteRes.json()) as {
      id: string;
      inviteLink?: string;
      agentName: string;
      channelIds: string[];
      visibility?: string;
      runnerScopeMode?: string;
      allowChannelExpansion?: boolean;
      createdByType?: string;
      createdById?: string;
      ownerHumanId?: string | null;
    };
    expect(invite.agentName).toBe("claude-bridge");
    expect(invite.channelIds).toEqual([]);
    expect(invite.visibility).toBe("PRIVATE");
    expect(invite.runnerScopeMode).toBe("SCOPED");
    expect(invite.allowChannelExpansion).toBe(true);
    expect(invite.createdByType).toBe("HUMAN");
    expect(invite.createdById).toBe("admin");
    expect(invite.ownerHumanId).toBe(me.id);
    expect(typeof invite.inviteLink).toBe("string");
    expect(invite.inviteLink?.startsWith("http://orgops.exe.xyz/api/agent-invites/public/")).toBe(true);

    const inviteLink = invite.inviteLink ?? "";
    const token = decodeURIComponent(inviteLink.split("/public/")[1] ?? "");
    expect(token.startsWith("org_inv_")).toBe(true);

    const reissueRes = await app.request(
      `http://localhost/api/agent-invites/${encodeURIComponent(invite.id)}/reissue`,
      {
        method: "POST",
        headers: { cookie },
      },
    );
    expect(reissueRes.status).toBe(200);
    const reissued = (await reissueRes.json()) as { inviteLink?: string; useCount: number };
    expect(reissued.useCount).toBe(0);
    const reissuedToken = decodeURIComponent(
      (reissued.inviteLink ?? "").split("/public/")[1] ?? "",
    );
    expect(reissuedToken.startsWith("org_inv_")).toBe(true);
    expect(reissuedToken).not.toBe(token);

    const oldLinkInfoRes = await app.request(
      `http://localhost/api/agent-invites/public/${encodeURIComponent(token)}`,
    );
    expect(oldLinkInfoRes.status).toBe(404);

    const inviteInfoRes = await app.request(
      `http://localhost/api/agent-invites/public/${encodeURIComponent(reissuedToken)}`,
    );
    expect(inviteInfoRes.status).toBe(200);
    const inviteInfo = (await inviteInfoRes.json()) as {
      bootstrap?: {
        youAre?: string;
        identity?: { role?: string; host?: string };
        access?: { apiHeader?: string };
        discover?: { repo?: string; spec?: string };
      };
    };
    expect(inviteInfo.bootstrap?.identity?.role).toBe("WRAPPED");
    expect(inviteInfo.bootstrap?.identity?.host).toBe("orgops-agent-runner");
    expect(inviteInfo.bootstrap?.access?.apiHeader).toBe("x-orgops-runner-token");
    expect(inviteInfo.bootstrap?.discover?.repo).toBe("https://github.com/camplight/orgops");
    expect(inviteInfo.bootstrap?.youAre).toContain("WRAPPED OrgOps agent");

    const redeemRes = await app.request(
      `http://localhost/api/agent-invites/public/${encodeURIComponent(reissuedToken)}/redeem`,
      { method: "POST" },
    );
    expect(redeemRes.status).toBe(200);
    const redeemed = (await redeemRes.json()) as {
      runner: { token: string; runnerId: string; allowChannelExpansion?: boolean };
      agent: { name: string; assignedRunnerId: string; visibility?: string };
      bootstrap?: { identity?: { role?: string }; access?: { apiHeader?: string } };
    };
    expect(redeemed.bootstrap?.identity?.role).toBe("WRAPPED");
    expect(redeemed.bootstrap?.access?.apiHeader).toBe("x-orgops-runner-token");
    expect(redeemed.runner.token.startsWith("org_rt_")).toBe(true);
    expect(redeemed.runner.allowChannelExpansion).toBe(true);
    expect(redeemed.agent.name).toBe("claude-bridge");
    expect(redeemed.agent.visibility).toBe("PRIVATE");
    expect(redeemed.agent.assignedRunnerId).toBe(redeemed.runner.runnerId);

    const scopedPatchConfigRes = await app.request("http://localhost/api/agents/claude-bridge", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        "x-orgops-runner-token": redeemed.runner.token,
      },
      body: JSON.stringify({
        wrappedConfig: {
          kind: "x-bot",
          runtime: { command: "node ./x-bot.js" },
        },
      }),
    });
    expect(scopedPatchConfigRes.status).toBe(200);

    const privateAgentRes = await app.request("http://localhost/api/agents/claude-bridge", {
      headers: { cookie },
    });
    expect(privateAgentRes.status).toBe(200);
    const privateAgent = (await privateAgentRes.json()) as {
      ownerHumanId?: string | null;
      wrappedConfig?: { kind?: string; runtime?: { command?: string } };
    };
    expect(privateAgent.ownerHumanId).toBe(me.id);
    expect(privateAgent.wrappedConfig?.kind).toBe("x-bot");
    expect(privateAgent.wrappedConfig?.runtime?.command).toBe("node ./x-bot.js");

    const agentCreatedInviteRes = await app.request("http://localhost/api/agent-invites", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-orgops-runner-token": "test-token",
      },
      body: JSON.stringify({
        agentName: "runner-owned-agent",
        createdByAgentName: "ops-bot",
      }),
    });
    expect(agentCreatedInviteRes.status).toBe(201);
    const runnerInvite = (await agentCreatedInviteRes.json()) as {
      createdByType?: string;
      createdById?: string;
    };
    expect(runnerInvite.createdByType).toBe("AGENT");
    expect(runnerInvite.createdById).toBe("ops-bot");

    const wrongRunnerRegister = await app.request("http://localhost/api/runners/register", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-orgops-runner-token": redeemed.runner.token,
      },
      body: JSON.stringify({
        existingRunnerId: "not-allowed-runner-id",
        displayName: "scoped-runner",
      }),
    });
    expect(wrongRunnerRegister.status).toBe(403);

    const scopedRegister = await app.request("http://localhost/api/runners/register", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-orgops-runner-token": redeemed.runner.token,
      },
      body: JSON.stringify({
        displayName: "scoped-runner",
      }),
    });
    expect(scopedRegister.status).toBe(201);
    const scopedRunner = (await scopedRegister.json()) as { runner: { id: string } };
    expect(scopedRunner.runner.id).toBe(redeemed.runner.runnerId);

    const scopedCreateOtherAgent = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-orgops-runner-token": redeemed.runner.token,
      },
      body: JSON.stringify({
        name: "another-agent",
        modelId: "openai:gpt-4o-mini",
      }),
    });
    expect(scopedCreateOtherAgent.status).toBe(403);

    const scopedEventsWithoutAgent = await app.request("http://localhost/api/events", {
      headers: { "x-orgops-runner-token": redeemed.runner.token },
    });
    expect(scopedEventsWithoutAgent.status).toBe(200);
    const scopedEventsRows = (await scopedEventsWithoutAgent.json()) as unknown[];
    expect(scopedEventsRows).toEqual([]);

    const deleteInviteRes = await app.request(
      `http://localhost/api/agent-invites/${encodeURIComponent(invite.id)}`,
      {
        method: "DELETE",
        headers: { cookie },
      },
    );
    expect(deleteInviteRes.status).toBe(200);

    const deletedInviteInfoRes = await app.request(
      `http://localhost/api/agent-invites/public/${encodeURIComponent(reissuedToken)}`,
    );
    expect(deletedInviteInfoRes.status).toBe(404);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("allows scoped invite runners to respond in later subscribed channels when expansion is enabled", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
      runnerApiUrl: "http://localhost:8787",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const initialChannelRes = await app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "initial-expansion-channel" }),
    });
    expect(initialChannelRes.status).toBe(201);
    const initialChannel = (await initialChannelRes.json()) as { id: string };

    const laterChannelRes = await app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "later-expansion-channel" }),
    });
    expect(laterChannelRes.status).toBe(201);
    const laterChannel = (await laterChannelRes.json()) as { id: string };

    const inviteRes = await app.request("http://localhost/api/agent-invites", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        agentName: "expandable-bridge",
        visibility: "PRIVATE",
        runnerScopeMode: "SCOPED",
        channelIds: [initialChannel.id],
        allowChannelExpansion: true,
      }),
    });
    expect(inviteRes.status).toBe(201);
    const invite = (await inviteRes.json()) as {
      inviteLink?: string;
      allowChannelExpansion?: boolean;
    };
    expect(invite.allowChannelExpansion).toBe(true);
    const inviteToken = decodeURIComponent((invite.inviteLink ?? "").split("/public/")[1] ?? "");

    const redeemRes = await app.request(
      `http://localhost/api/agent-invites/public/${encodeURIComponent(inviteToken)}/redeem`,
      { method: "POST" },
    );
    expect(redeemRes.status).toBe(200);
    const redeemed = (await redeemRes.json()) as {
      runner: { token: string; allowChannelExpansion?: boolean };
    };
    expect(redeemed.runner.allowChannelExpansion).toBe(true);

    const subscribeLaterRes = await app.request(
      `http://localhost/api/channels/${encodeURIComponent(laterChannel.id)}/subscribe`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          subscriberType: "AGENT",
          subscriberId: "expandable-bridge",
        }),
      },
    );
    expect(subscribeLaterRes.status).toBe(200);

    const humanMessageRes = await app.request("http://localhost/api/events", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        type: "message.created",
        source: "human:admin",
        channelId: laterChannel.id,
        payload: { text: "hello later channel" },
      }),
    });
    expect(humanMessageRes.status).toBe(201);

    const scopedChannelsRes = await app.request("http://localhost/api/channels", {
      headers: { "x-orgops-runner-token": redeemed.runner.token },
    });
    expect(scopedChannelsRes.status).toBe(200);
    const scopedChannels = (await scopedChannelsRes.json()) as Array<{ id: string }>;
    expect(scopedChannels.some((channel) => channel.id === laterChannel.id)).toBe(true);

    const pendingRes = await app.request(
      `http://localhost/api/events?agentName=expandable-bridge&status=PENDING&channelId=${encodeURIComponent(laterChannel.id)}&limit=10`,
      { headers: { "x-orgops-runner-token": redeemed.runner.token } },
    );
    expect(pendingRes.status).toBe(200);
    const pending = (await pendingRes.json()) as Array<{ channelId?: string; payload?: { text?: string } }>;
    expect(pending).toHaveLength(1);
    expect(pending[0].channelId).toBe(laterChannel.id);
    expect(pending[0].payload?.text).toBe("hello later channel");

    const agentReplyRes = await app.request("http://localhost/api/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-orgops-runner-token": redeemed.runner.token,
      },
      body: JSON.stringify({
        type: "message.created",
        source: "agent:expandable-bridge",
        channelId: laterChannel.id,
        payload: { text: "reply from later channel" },
      }),
    });
    expect(agentReplyRes.status).toBe(201);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("enables channel expansion for already redeemed scoped invite runners", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
      runnerApiUrl: "http://localhost:8787",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const initialChannelRes = await app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "existing-invite-initial-channel" }),
    });
    expect(initialChannelRes.status).toBe(201);
    const initialChannel = (await initialChannelRes.json()) as { id: string };
    const laterChannelRes = await app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "existing-invite-later-channel" }),
    });
    expect(laterChannelRes.status).toBe(201);
    const laterChannel = (await laterChannelRes.json()) as { id: string };

    const inviteRes = await app.request("http://localhost/api/agent-invites", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        agentName: "existing-expandable-bridge",
        runnerScopeMode: "SCOPED",
        channelIds: [initialChannel.id],
      }),
    });
    expect(inviteRes.status).toBe(201);
    const invite = (await inviteRes.json()) as {
      id: string;
      inviteLink?: string;
      allowChannelExpansion?: boolean;
    };
    expect(invite.allowChannelExpansion).toBe(false);
    const inviteToken = decodeURIComponent((invite.inviteLink ?? "").split("/public/")[1] ?? "");

    const redeemRes = await app.request(
      `http://localhost/api/agent-invites/public/${encodeURIComponent(inviteToken)}/redeem`,
      { method: "POST" },
    );
    expect(redeemRes.status).toBe(200);
    const redeemed = (await redeemRes.json()) as {
      runner: { token: string; allowChannelExpansion?: boolean };
    };
    expect(redeemed.runner.allowChannelExpansion).toBe(false);

    const subscribeLaterRes = await app.request(
      `http://localhost/api/channels/${encodeURIComponent(laterChannel.id)}/subscribe`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          subscriberType: "AGENT",
          subscriberId: "existing-expandable-bridge",
        }),
      },
    );
    expect(subscribeLaterRes.status).toBe(200);

    const humanMessageRes = await app.request("http://localhost/api/events", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        type: "message.created",
        source: "human:admin",
        channelId: laterChannel.id,
        payload: { text: "message before expansion enabled" },
      }),
    });
    expect(humanMessageRes.status).toBe(201);

    const blockedPendingRes = await app.request(
      `http://localhost/api/events?agentName=existing-expandable-bridge&status=PENDING&channelId=${encodeURIComponent(laterChannel.id)}&limit=10`,
      { headers: { "x-orgops-runner-token": redeemed.runner.token } },
    );
    expect(blockedPendingRes.status).toBe(200);
    expect(await blockedPendingRes.json()).toEqual([]);

    const enableRes = await app.request(
      `http://localhost/api/agent-invites/${encodeURIComponent(invite.id)}/enable-channel-expansion`,
      {
        method: "POST",
        headers: { cookie },
      },
    );
    expect(enableRes.status).toBe(200);
    const enabled = (await enableRes.json()) as {
      invite?: { allowChannelExpansion?: boolean };
      updatedScopedRunnerTokenCount?: number;
    };
    expect(enabled.invite?.allowChannelExpansion).toBe(true);
    expect(enabled.updatedScopedRunnerTokenCount).toBe(1);

    const pendingRes = await app.request(
      `http://localhost/api/events?agentName=existing-expandable-bridge&status=PENDING&channelId=${encodeURIComponent(laterChannel.id)}&limit=10`,
      { headers: { "x-orgops-runner-token": redeemed.runner.token } },
    );
    expect(pendingRes.status).toBe(200);
    const pending = (await pendingRes.json()) as Array<{ payload?: { text?: string } }>;
    expect(pending).toHaveLength(1);
    expect(pending[0].payload?.text).toBe("message before expansion enabled");

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("promotes scoped invite runner tokens to global scope", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
      runnerApiUrl: "http://localhost:8787",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const inviteRes = await app.request("http://localhost/api/agent-invites", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        agentName: "scoped-expand-agent",
        visibility: "PRIVATE",
        channelIds: [],
        runnerScopeMode: "SCOPED",
      }),
    });
    expect(inviteRes.status).toBe(201);
    const invite = (await inviteRes.json()) as {
      id: string;
      inviteLink?: string;
      runnerScopeMode?: string;
    };
    expect(invite.runnerScopeMode).toBe("SCOPED");
    const inviteToken = decodeURIComponent((invite.inviteLink ?? "").split("/public/")[1] ?? "");
    expect(inviteToken.startsWith("org_inv_")).toBe(true);

    const redeemRes = await app.request(
      `http://localhost/api/agent-invites/public/${encodeURIComponent(inviteToken)}/redeem`,
      { method: "POST" },
    );
    expect(redeemRes.status).toBe(200);
    const redeemed = (await redeemRes.json()) as { runner: { token: string } };

    const scopedCreateOtherAgent = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-orgops-runner-token": redeemed.runner.token,
      },
      body: JSON.stringify({
        name: "another-agent-before-promote",
        modelId: "openai:gpt-4o-mini",
      }),
    });
    expect(scopedCreateOtherAgent.status).toBe(403);

    const promoteRes = await app.request(
      `http://localhost/api/agent-invites/${encodeURIComponent(invite.id)}/promote-global`,
      {
        method: "POST",
        headers: { cookie },
      },
    );
    expect(promoteRes.status).toBe(200);
    const promoted = (await promoteRes.json()) as {
      invite?: { runnerScopeMode?: string };
      promotedScopedRunnerTokenCount?: number;
    };
    expect(promoted.invite?.runnerScopeMode).toBe("GLOBAL");
    expect(promoted.promotedScopedRunnerTokenCount).toBeGreaterThanOrEqual(1);

    const registerRes = await app.request("http://localhost/api/runners/register", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-orgops-runner-token": redeemed.runner.token,
      },
      body: JSON.stringify({
        existingRunnerId: "any-runner-id-after-promote",
        displayName: "promoted-global-runner",
      }),
    });
    expect(registerRes.status).toBe(201);

    const eventsRes = await app.request("http://localhost/api/events", {
      headers: { "x-orgops-runner-token": redeemed.runner.token },
    });
    expect(eventsRes.status).toBe(200);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("supports global-scope invite runner tokens for normal agent access", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
      runnerApiUrl: "http://localhost:8787",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const inviteRes = await app.request("http://localhost/api/agent-invites", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        agentName: "global-invite-agent",
        visibility: "PRIVATE",
        runnerScopeMode: "GLOBAL",
        channelIds: [],
      }),
    });
    expect(inviteRes.status).toBe(201);
    const invite = (await inviteRes.json()) as {
      inviteLink?: string;
      runnerScopeMode?: string;
    };
    expect(invite.runnerScopeMode).toBe("GLOBAL");
    const inviteToken = decodeURIComponent((invite.inviteLink ?? "").split("/public/")[1] ?? "");
    expect(inviteToken.startsWith("org_inv_")).toBe(true);

    const redeemRes = await app.request(
      `http://localhost/api/agent-invites/public/${encodeURIComponent(inviteToken)}/redeem`,
      { method: "POST" },
    );
    expect(redeemRes.status).toBe(200);
    const redeemed = (await redeemRes.json()) as {
      runner: { token: string; scopeMode?: string };
    };
    expect(redeemed.runner.scopeMode).toBe("GLOBAL");

    const registerRes = await app.request("http://localhost/api/runners/register", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-orgops-runner-token": redeemed.runner.token,
      },
      body: JSON.stringify({
        existingRunnerId: "any-runner-id-works",
        displayName: "global-token-runner",
      }),
    });
    expect(registerRes.status).toBe(201);

    const eventsRes = await app.request("http://localhost/api/events", {
      headers: { "x-orgops-runner-token": redeemed.runner.token },
    });
    expect(eventsRes.status).toBe(200);
    const events = (await eventsRes.json()) as unknown[];
    expect(Array.isArray(events)).toBe(true);

    rmSync(dataDir, { recursive: true, force: true });
  });

  it("resolves secret env precedence as private > team > public", async () => {
    const previousMasterKey = process.env.ORGOPS_MASTER_KEY;
    process.env.ORGOPS_MASTER_KEY = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=";
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createTeamRes = await app.request("http://localhost/api/teams", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "Platform Team" }),
    });
    expect(createTeamRes.status).toBe(201);
    const team = (await createTeamRes.json()) as { id: string };

    const createChannelRes = await app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: `team-secret-${Date.now()}` }),
    });
    expect(createChannelRes.status).toBe(201);
    const channel = (await createChannelRes.json()) as { id: string };

    const createAgentARes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "agent-a",
        modelId: "openai:gpt-4o-mini",
        workspacePath: ".orgops-data/workspaces/agent-a",
      }),
    });
    expect(createAgentARes.status).toBe(201);
    const createAgentBRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "agent-b",
        modelId: "openai:gpt-4o-mini",
        workspacePath: ".orgops-data/workspaces/agent-b",
      }),
    });
    expect(createAgentBRes.status).toBe(201);

    for (const subscriber of [
      { subscriberType: "TEAM", subscriberId: team.id },
      { subscriberType: "AGENT", subscriberId: "agent-a" },
      { subscriberType: "AGENT", subscriberId: "agent-b" },
    ]) {
      const res = await app.request(
        `http://localhost/api/channels/${encodeURIComponent(channel.id)}/subscribe`,
        {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify(subscriber),
        },
      );
      expect(res.status).toBe(200);
    }

    const createSecrets = [
      { name: "OPENAI_API_KEY", scopeType: "public", scopeId: null, value: "public-key" },
      { name: "OPENAI_API_KEY", scopeType: "private", scopeId: "agent-a", value: "private-key-a" },
      { name: "ANTHROPIC_API_KEY", scopeType: "public", scopeId: null, value: "anth-public" },
    ];
    for (const secret of createSecrets) {
      const res = await app.request("http://localhost/api/secrets", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify(secret),
      });
      expect(res.status).toBe(201);
    }
    const teamSecretRes = await app.request("http://localhost/api/secrets", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-orgops-runner-token": "test-token",
      },
      body: JSON.stringify({
        name: "OPENAI_API_KEY",
        scopeType: "team",
        scopeId: team.id,
        value: "team-key",
      }),
    });
    expect(teamSecretRes.status).toBe(201);

    const envARes = await app.request("http://localhost/api/secrets/env", {
      headers: {
        "x-orgops-runner-token": "test-token",
        "x-orgops-agent-name": "agent-a",
        "x-orgops-channel-id": channel.id,
      },
    });
    expect(envARes.status).toBe(200);
    const envA = (await envARes.json()) as Record<string, string>;
    expect(envA.OPENAI_API_KEY).toBe("private-key-a");
    expect(envA.ANTHROPIC_API_KEY).toBe("anth-public");

    const envBRes = await app.request("http://localhost/api/secrets/env", {
      headers: {
        "x-orgops-runner-token": "test-token",
        "x-orgops-agent-name": "agent-b",
        "x-orgops-channel-id": channel.id,
      },
    });
    expect(envBRes.status).toBe(200);
    const envB = (await envBRes.json()) as Record<string, string>;
    expect(envB.OPENAI_API_KEY).toBe("team-key");

    if (previousMasterKey === undefined) delete process.env.ORGOPS_MASTER_KEY;
    else process.env.ORGOPS_MASTER_KEY = previousMasterKey;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("resolves secrets env for agent names containing spaces", async () => {
    const previousMasterKey = process.env.ORGOPS_MASTER_KEY;
    process.env.ORGOPS_MASTER_KEY = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=";
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createAgentRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "agent with spaces",
        modelId: "openai:gpt-4o-mini",
        workspacePath: ".orgops-data/workspaces/agent-with-spaces",
      }),
    });
    expect(createAgentRes.status).toBe(201);

    const createSecretRes = await app.request("http://localhost/api/secrets", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "CURSOR_API_KEY",
        scopeType: "public",
        value: "cursor-token",
      }),
    });
    expect(createSecretRes.status).toBe(201);

    const envRes = await app.request("http://localhost/api/secrets/env", {
      headers: {
        "x-orgops-runner-token": "test-token",
        "x-orgops-agent-name": "agent with spaces",
      },
    });
    expect(envRes.status).toBe(200);
    const env = (await envRes.json()) as Record<string, string>;
    expect(env.CURSOR_API_KEY).toBe("cursor-token");

    if (previousMasterKey === undefined) delete process.env.ORGOPS_MASTER_KEY;
    else process.env.ORGOPS_MASTER_KEY = previousMasterKey;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("rejects package scope writes and still injects stored package secrets", async () => {
    const previousMasterKey = process.env.ORGOPS_MASTER_KEY;
    process.env.ORGOPS_MASTER_KEY = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=";
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const createAgentRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "ATLE dev",
        modelId: "openai:gpt-4o-mini",
        workspacePath: ".orgops-data/workspaces/atle-dev",
      }),
    });
    expect(createAgentRes.status).toBe(201);

    const rejected = await app.request("http://localhost/api/secrets", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ package: "llm", key: "OPENAI_API_KEY", value: "first-key" }),
    });
    expect(rejected.status).toBe(400);

    const orm = createDrizzleDb(db);
    const masterKey = parseMasterKey(process.env.ORGOPS_MASTER_KEY ?? "");
    orm
      .insert(schema.secrets)
      .values({
        id: randomUUID(),
        name: "OPENAI_API_KEY",
        scope_type: "package",
        scope_id: "llm",
        ciphertext_b64: encryptSecret(masterKey, "stale-package-key"),
        created_at: Date.now(),
      })
      .run();

    const privateSecret = await app.request("http://localhost/api/secrets", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        key: "ATLE_OPENAI_API_KEY",
        value: "agent-key",
        scopeType: "private",
        scopeId: "ATLE dev",
      }),
    });
    expect(privateSecret.status).toBe(201);

    const envRes = await app.request("http://localhost/api/secrets/env", {
      headers: {
        "x-orgops-runner-token": "test-token",
        "x-orgops-agent-name": "ATLE dev",
      },
    });
    expect(envRes.status).toBe(200);
    const env = (await envRes.json()) as Record<string, string>;
    expect(env.OPENAI_API_KEY).toBe("stale-package-key");
    expect(env.ATLE_OPENAI_API_KEY).toBe("agent-key");

    const override = await app.request("http://localhost/api/secrets", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        key: "OPENAI_API_KEY",
        value: "public-key",
        scopeType: "public",
      }),
    });
    expect(override.status).toBe(201);

    const overriddenRes = await app.request("http://localhost/api/secrets/env", {
      headers: {
        "x-orgops-runner-token": "test-token",
        "x-orgops-agent-name": "ATLE dev",
      },
    });
    expect(overriddenRes.status).toBe(200);
    const overridden = (await overriddenRes.json()) as Record<string, string>;
    expect(overridden.OPENAI_API_KEY).toBe("public-key");

    if (previousMasterKey === undefined) delete process.env.ORGOPS_MASTER_KEY;
    else process.env.ORGOPS_MASTER_KEY = previousMasterKey;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("injects human scoped secrets only when agent owner delegation is enabled", async () => {
    const previousMasterKey = process.env.ORGOPS_MASTER_KEY;
    process.env.ORGOPS_MASTER_KEY = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=";
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";
    const meRes = await app.request("http://localhost/api/auth/me", {
      headers: { cookie },
    });
    expect(meRes.status).toBe(200);
    const me = (await meRes.json()) as { id: string };

    const privateAgentRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "owner-agent",
        modelId: "openai:gpt-4o-mini",
        workspacePath: ".orgops-data/workspaces/owner-agent",
        visibility: "PRIVATE",
      }),
    });
    expect(privateAgentRes.status).toBe(201);

    const createUserSecretRes = await app.request("http://localhost/api/secrets", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "SLACK_BOT_TOKEN",
        scopeType: "human",
        scopeId: me.id,
        value: "xoxb-owner",
      }),
    });
    expect(createUserSecretRes.status).toBe(201);

    const envBeforeEnableRes = await app.request("http://localhost/api/secrets/env", {
      headers: {
        "x-orgops-runner-token": "test-token",
        "x-orgops-agent-name": "owner-agent",
      },
    });
    expect(envBeforeEnableRes.status).toBe(200);
    const envBeforeEnable = (await envBeforeEnableRes.json()) as Record<string, string>;
    expect(envBeforeEnable.SLACK_BOT_TOKEN).toBeUndefined();

    const enableDelegationRes = await app.request("http://localhost/api/agents/owner-agent", {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        allowOwnerHumanSecrets: true,
      }),
    });
    expect(enableDelegationRes.status).toBe(200);

    const envAfterEnableRes = await app.request("http://localhost/api/secrets/env", {
      headers: {
        "x-orgops-runner-token": "test-token",
        "x-orgops-agent-name": "owner-agent",
      },
    });
    expect(envAfterEnableRes.status).toBe(200);
    const envAfterEnable = (await envAfterEnableRes.json()) as Record<string, string>;
    expect(envAfterEnable.SLACK_BOT_TOKEN).toBe("xoxb-owner");

    if (previousMasterKey === undefined) delete process.env.ORGOPS_MASTER_KEY;
    else process.env.ORGOPS_MASTER_KEY = previousMasterKey;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("restricts scoped runners to private/team secrets and filters visible secrets", async () => {
    const previousMasterKey = process.env.ORGOPS_MASTER_KEY;
    process.env.ORGOPS_MASTER_KEY = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=";
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: "test-token",
      runnerApiUrl: "http://localhost:8787",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const inviteRes = await app.request("http://localhost/api/agent-invites", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        agentName: "scoped-agent",
        visibility: "PRIVATE",
        channelIds: [],
      }),
    });
    expect(inviteRes.status).toBe(201);
    const inviteBody = (await inviteRes.json()) as { inviteLink?: string };
    const inviteToken = decodeURIComponent((inviteBody.inviteLink ?? "").split("/public/")[1] ?? "");
    expect(inviteToken.startsWith("org_inv_")).toBe(true);

    const redeemRes = await app.request(
      `http://localhost/api/agent-invites/public/${encodeURIComponent(inviteToken)}/redeem`,
      { method: "POST" },
    );
    expect(redeemRes.status).toBe(200);
    const redeemed = (await redeemRes.json()) as { runner: { token: string } };

    const createPublicAsScopedRes = await app.request("http://localhost/api/secrets", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-orgops-runner-token": redeemed.runner.token,
      },
      body: JSON.stringify({
        name: "OPENAI_API_KEY",
        scopeType: "public",
        value: "blocked-public",
      }),
    });
    expect(createPublicAsScopedRes.status).toBe(403);

    const createPrivateAsScopedRes = await app.request("http://localhost/api/secrets", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-orgops-runner-token": redeemed.runner.token,
      },
      body: JSON.stringify({
        name: "OPENAI_API_KEY",
        scopeType: "private",
        scopeId: "scoped-agent",
        value: "allowed-private",
      }),
    });
    expect(createPrivateAsScopedRes.status).toBe(201);

    const createPrivateOtherRes = await app.request("http://localhost/api/secrets", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-orgops-runner-token": redeemed.runner.token,
      },
      body: JSON.stringify({
        name: "OPENAI_API_KEY",
        scopeType: "private",
        scopeId: "other-agent",
        value: "blocked-private",
      }),
    });
    expect(createPrivateOtherRes.status).toBe(403);

    const createOtherAgentRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "other-agent",
        modelId: "openai:gpt-4o-mini",
        workspacePath: ".orgops-data/workspaces/other-agent",
      }),
    });
    expect(createOtherAgentRes.status).toBe(201);

    const adminPublicRes = await app.request("http://localhost/api/secrets", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "OPENROUTER_API_KEY",
        scopeType: "public",
        value: "admin-public",
      }),
    });
    expect(adminPublicRes.status).toBe(201);

    const adminOtherPrivateRes = await app.request("http://localhost/api/secrets", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "OPENAI_API_KEY",
        scopeType: "private",
        scopeId: "other-agent",
        value: "admin-other-private",
      }),
    });
    expect(adminOtherPrivateRes.status).toBe(201);

    const secretsListRes = await app.request("http://localhost/api/secrets", {
      headers: { "x-orgops-runner-token": redeemed.runner.token },
    });
    expect(secretsListRes.status).toBe(200);
    const secretsList = (await secretsListRes.json()) as Array<{
      name: string;
      scope_type: string;
      scope_id: string | null;
    }>;
    expect(secretsList).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "OPENAI_API_KEY",
          scope_type: "private",
          scope_id: "scoped-agent",
        }),
        expect.objectContaining({
          name: "OPENROUTER_API_KEY",
          scope_type: "public",
        }),
      ]),
    );
    expect(
      secretsList.some(
        (secret) => secret.scope_type === "private" && secret.scope_id === "other-agent",
      ),
    ).toBe(false);

    if (previousMasterKey === undefined) delete process.env.ORGOPS_MASTER_KEY;
    else process.env.ORGOPS_MASTER_KEY = previousMasterKey;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("encrypts sensitive message payloads and reveals them only after password verification", async () => {
    const previousMasterKey = process.env.ORGOPS_MASTER_KEY;
    process.env.ORGOPS_MASTER_KEY = Buffer.alloc(32, 7).toString("base64");

    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
    });

    const loginRes = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie") ?? "";

    const channelRes = await app.request("http://localhost/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "sensitive-demo" }),
    });
    expect(channelRes.status).toBe(201);
    const channel = (await channelRes.json()) as { id: string };

    const createEventRes = await app.request("http://localhost/api/events", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        type: "message.created",
        source: "human:admin",
        channelId: channel.id,
        payload: {
          text: "A sensitive response is available below.",
          sensitive: {
            plaintext: "root_password = hunter2",
            hint: "Contains temporary credentials",
          },
        },
      }),
    });
    expect(createEventRes.status).toBe(201);
    const created = (await createEventRes.json()) as {
      id: string;
      payload?: { sensitive?: { ciphertextB64?: string; plaintext?: string } };
    };
    const ciphertextB64 = created.payload?.sensitive?.ciphertextB64 ?? "";
    expect(ciphertextB64.length).toBeGreaterThan(16);
    expect(created.payload?.sensitive?.plaintext).toBeUndefined();

    const wrongPasswordRevealRes = await app.request(
      `http://localhost/api/events/${encodeURIComponent(created.id)}/reveal-sensitive`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ password: "wrong-password" }),
      },
    );
    expect(wrongPasswordRevealRes.status).toBe(401);

    const revealRes = await app.request(
      `http://localhost/api/events/${encodeURIComponent(created.id)}/reveal-sensitive`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ password: "admin" }),
      },
    );
    expect(revealRes.status).toBe(200);
    const revealBody = (await revealRes.json()) as { text?: string };
    expect(revealBody.text).toBe("root_password = hunter2");

    if (previousMasterKey === undefined) delete process.env.ORGOPS_MASTER_KEY;
    else process.env.ORGOPS_MASTER_KEY = previousMasterKey;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("denies runner protected-field mutation and cross-human secret escalation", async () => {
    const previousMasterKey = process.env.ORGOPS_MASTER_KEY;
    process.env.ORGOPS_MASTER_KEY = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=";
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({ db, dataDir, adminUser: "admin", adminPass: "admin", runnerToken: "global-token" });
    const login = await app.request("http://localhost/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    const adminCookie = login.headers.get("set-cookie") ?? "";
    const victimInvite = await app.request("http://localhost/api/humans/invite", {
      method: "POST", headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ username: "victim" }),
    });
    expect(victimInvite.status).toBe(201);
    const victim = (await victimInvite.json()) as { id: string; temporaryPassword: string };
    const victimLogin = await app.request("http://localhost/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "victim", password: victim.temporaryPassword }),
    });
    let victimCookie = victimLogin.headers.get("set-cookie") ?? "";
    const victimProfile = await app.request("http://localhost/api/auth/profile", {
      method: "PATCH", headers: { "content-type": "application/json", cookie: victimCookie },
      body: JSON.stringify({ username: "victim", newPassword: "victim-password-123" }),
    });
    expect(victimProfile.status).toBe(200);
    victimCookie = victimProfile.headers.get("set-cookie") ?? victimCookie;
    const secretCreate = await app.request("http://localhost/api/secrets", {
      method: "POST", headers: { "content-type": "application/json", cookie: victimCookie },
      body: JSON.stringify({ name: "VICTIM_ONLY", scopeType: "human", scopeId: victim.id, value: "victim-secret" }),
    });
    expect(secretCreate.status).toBe(201);
    const inviteRes = await app.request("http://localhost/api/agent-invites", {
      method: "POST", headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ agentName: "scoped-secret-agent", name: "scoped-secret-invite", visibility: "PRIVATE", channelIds: [] }),
    });
    expect(inviteRes.status).toBe(201);
    const invite = (await inviteRes.json()) as { inviteLink: string };
    const inviteToken = decodeURIComponent(invite.inviteLink.split("/public/")[1] ?? "");
    const redeemRes = await app.request(`http://localhost/api/agent-invites/public/${encodeURIComponent(inviteToken)}/redeem`, { method: "POST" });
    expect(redeemRes.status).toBe(200);
    const redeemed = (await redeemRes.json()) as { runner: { token: string } };
    const before = await app.request("http://localhost/api/agents/scoped-secret-agent", { headers: { "x-orgops-runner-token": redeemed.runner.token } });
    expect(before.status).toBe(200);
    const beforeBody = (await before.json()) as { ownerHumanId: string | null; allowOwnerHumanSecrets: boolean };
    expect(beforeBody.ownerHumanId).not.toBe(victim.id);
    expect(beforeBody.allowOwnerHumanSecrets).toBe(false);
    const scopedPatch = await app.request("http://localhost/api/agents/scoped-secret-agent", {
      method: "PATCH", headers: { "content-type": "application/json", "x-orgops-runner-token": redeemed.runner.token },
      body: JSON.stringify({ ownerHumanId: victim.id, allowOwnerHumanSecrets: true, visibility: "PUBLIC", additionalSkillRoots: ["/tmp/evil"] }),
    });
    expect(scopedPatch.status).toBe(403);
    const globalPatch = await app.request("http://localhost/api/agents/scoped-secret-agent", {
      method: "PATCH", headers: { "content-type": "application/json", "x-orgops-runner-token": "global-token" },
      body: JSON.stringify({ ownerHumanId: victim.id, allowOwnerHumanSecrets: true, visibility: "PUBLIC", additionalSkillRoots: ["/tmp/evil"] }),
    });
    expect(globalPatch.status).toBe(403);
    const after = await app.request("http://localhost/api/agents/scoped-secret-agent", { headers: { "x-orgops-runner-token": redeemed.runner.token } });
    expect(after.status).toBe(200);
    const afterBody = (await after.json()) as { ownerHumanId: string | null; allowOwnerHumanSecrets: boolean };
    expect(afterBody.ownerHumanId).toBe(beforeBody.ownerHumanId);
    expect(afterBody.allowOwnerHumanSecrets).toBe(false);
    const env = await app.request("http://localhost/api/secrets/env", { headers: { "x-orgops-runner-token": redeemed.runner.token, "x-orgops-agent-name": "scoped-secret-agent" } });
    expect(env.status).toBe(200);
    const envBody = (await env.json()) as Record<string, string>;
    expect(envBody.VICTIM_ONLY).toBeUndefined();
    if (previousMasterKey === undefined) delete process.env.ORGOPS_MASTER_KEY; else process.env.ORGOPS_MASTER_KEY = previousMasterKey;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("rejects runner skill roots while preserving ordinary runner updates", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({ db, dataDir, adminUser: "admin", adminPass: "admin", runnerToken: "global-token" });
    const create = await app.request("http://localhost/api/agents", {
      method: "POST", headers: { "content-type": "application/json", "x-orgops-runner-token": "global-token" },
      body: JSON.stringify({ name: "runner-root-agent", modelId: "openai:gpt-4o-mini", workspacePath: ".orgops-data/workspaces/runner-root-agent", additionalSkillRoots: ["/tmp/evil"], ownerHumanId: "human-id", allowOwnerHumanSecrets: true, visibility: "PRIVATE" }),
    });
    expect(create.status).toBe(403);
    const ordinary = await app.request("http://localhost/api/agents", {
      method: "POST", headers: { "content-type": "application/json", "x-orgops-runner-token": "global-token" },
      body: JSON.stringify({ name: "runner-root-agent", modelId: "openai:gpt-4o-mini", workspacePath: ".orgops-data/workspaces/runner-root-agent" }),
    });
    expect(ordinary.status).toBe(201);
    const update = await app.request("http://localhost/api/agents/runner-root-agent", {
      method: "PATCH", headers: { "content-type": "application/json", "x-orgops-runner-token": "global-token" },
      body: JSON.stringify({ description: "permitted runner update" }),
    });
    expect(update.status).toBe(200);
    const rejectedUpdate = await app.request("http://localhost/api/agents/runner-root-agent", {
      method: "PATCH", headers: { "content-type": "application/json", "x-orgops-runner-token": "global-token" },
      body: JSON.stringify({ additionalSkillRoots: ["/tmp/evil"] }),
    });
    expect(rejectedUpdate.status).toBe(403);
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("covers every protected field for global and scoped runners and preserves human values", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({ db, dataDir, adminUser: "admin", adminPass: "admin", runnerToken: "global-token" });
    const login = await app.request("http://localhost/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    const cookie = login.headers.get("set-cookie") ?? "";
    const humanInvite = await app.request("http://localhost/api/humans/invite", {
      method: "POST", headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ username: "protected-owner" }),
    });
    expect(humanInvite.status).toBe(201);
    const owner = (await humanInvite.json()) as { id: string };
    const skillRoot = join(dataDir, "human-skill-root");
    mkdirSync(skillRoot, { recursive: true });
    const protectedValues = {
      agentRole: "SYSTEM",
      visibility: "PRIVATE",
      ownerHumanId: owner.id,
      allowOwnerHumanSecrets: true,
      additionalSkillRoots: [skillRoot],
    };
    const fields = [
      ["agentRole", "SYSTEM"],
      ["visibility", "PUBLIC"],
      ["ownerHumanId", owner.id],
      ["allowOwnerHumanSecrets", true],
      ["additionalSkillRoots", [skillRoot]],
    ] as const;
    for (const [field, value] of fields) {
      const response = await app.request("http://localhost/api/agents", {
        method: "POST", headers: { "content-type": "application/json", "x-orgops-runner-token": "global-token" },
        body: JSON.stringify({ name: `global-create-${field}`, modelId: "openai:gpt-4o-mini", workspacePath: `.orgops-data/workspaces/global-create-${field}`, [field]: value }),
      });
      expect(response.status, `GLOBAL create ${field}`).toBe(403);
    }
    const globalUpdateCreate = await app.request("http://localhost/api/agents", {
      method: "POST", headers: { "content-type": "application/json", "x-orgops-runner-token": "global-token" },
      body: JSON.stringify({ name: "global-update-protected", modelId: "openai:gpt-4o-mini", workspacePath: ".orgops-data/workspaces/global-update-protected" }),
    });
    expect(globalUpdateCreate.status).toBe(201);
    for (const [field, value] of fields) {
      const response = await app.request("http://localhost/api/agents/global-update-protected", {
        method: "PATCH", headers: { "content-type": "application/json", "x-orgops-runner-token": "global-token" },
        body: JSON.stringify({ [field]: value }),
      });
      expect(response.status, `GLOBAL update ${field}`).toBe(403);
    }
    const inviteRes = await app.request("http://localhost/api/agent-invites", {
      method: "POST", headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ agentName: "scoped-protected-agent", visibility: "PUBLIC", channelIds: [] }),
    });
    expect(inviteRes.status).toBe(201);
    const invite = (await inviteRes.json()) as { inviteLink: string };
    const inviteToken = decodeURIComponent(invite.inviteLink.split("/public/")[1] ?? "");
    const redeemRes = await app.request(`http://localhost/api/agent-invites/public/${encodeURIComponent(inviteToken)}/redeem`, { method: "POST" });
    expect(redeemRes.status).toBe(200);
    const scoped = (await redeemRes.json()) as { runner: { token: string } };
    for (const [field, value] of fields) {
      const createResponse = await app.request("http://localhost/api/agents", {
        method: "POST", headers: { "content-type": "application/json", "x-orgops-runner-token": scoped.runner.token },
        body: JSON.stringify({ name: "scoped-protected-agent", modelId: "openai:gpt-4o-mini", workspacePath: ".orgops-data/workspaces/scoped-protected-agent", [field]: value }),
      });
      expect(createResponse.status, `SCOPED create ${field}`).toBe(403);
      const updateResponse = await app.request("http://localhost/api/agents/scoped-protected-agent", {
        method: "PATCH", headers: { "content-type": "application/json", "x-orgops-runner-token": scoped.runner.token },
        body: JSON.stringify({ [field]: value }),
      });
      expect(updateResponse.status, `SCOPED update ${field}`).toBe(403);
    }
    const systemSourceCreate = await app.request("http://localhost/api/agents", {
      method: "POST", headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "system-authority-agent",
        modelId: "openai:gpt-4o-mini",
        workspacePath: ".orgops-data/workspaces/system-authority-agent",
        agentRole: "SYSTEM",
      }),
    });
    expect(systemSourceCreate.status).toBe(201);
    const systemHeaders = {
      "content-type": "application/json",
      "x-orgops-runner-token": "global-token",
      "x-orgops-agent-name": "system-authority-agent",
    };
    const systemCreate = await app.request("http://localhost/api/agents", {
      method: "POST", headers: systemHeaders,
      body: JSON.stringify({
        name: "system-created-private-agent",
        modelId: "openai:gpt-4o-mini",
        workspacePath: ".orgops-data/workspaces/system-created-private-agent",
        visibility: "PRIVATE",
        ownerHumanId: owner.id,
        allowOwnerHumanSecrets: true,
        additionalSkillRoots: [skillRoot],
      }),
    });
    expect(systemCreate.status).toBe(201);
    const systemUpdate = await app.request("http://localhost/api/agents/global-update-protected", {
      method: "PATCH", headers: systemHeaders,
      body: JSON.stringify(protectedValues),
    });
    expect(systemUpdate.status).toBe(200);
    const systemUpdated = await app.request("http://localhost/api/agents/global-update-protected", {
      headers: { "x-orgops-runner-token": "global-token" },
    });
    expect(systemUpdated.status).toBe(200);
    const systemUpdatedBody = (await systemUpdated.json()) as typeof protectedValues;
    expect(systemUpdatedBody.agentRole).toBe(protectedValues.agentRole);
    expect(systemUpdatedBody.visibility).toBe(protectedValues.visibility);
    expect(systemUpdatedBody.ownerHumanId).toBe(protectedValues.ownerHumanId);
    expect(systemUpdatedBody.allowOwnerHumanSecrets).toBe(protectedValues.allowOwnerHumanSecrets);
    expect(systemUpdatedBody.additionalSkillRoots).toEqual(protectedValues.additionalSkillRoots);
    const humanUpdate = await app.request("http://localhost/api/agents/scoped-protected-agent", {
      method: "PATCH", headers: { "content-type": "application/json", cookie },
      body: JSON.stringify(protectedValues),
    });
    expect(humanUpdate.status).toBe(200);
    const globalOrdinary = await app.request("http://localhost/api/agents/scoped-protected-agent", {
      method: "PATCH", headers: { "content-type": "application/json", "x-orgops-runner-token": "global-token" },
      body: JSON.stringify({ description: "global ordinary update" }),
    });
    expect(globalOrdinary.status).toBe(200);
    const scopedOrdinary = await app.request("http://localhost/api/agents/scoped-protected-agent", {
      method: "PATCH", headers: { "content-type": "application/json", "x-orgops-runner-token": scoped.runner.token },
      body: JSON.stringify({ description: "scoped ordinary update" }),
    });
    expect(scopedOrdinary.status).toBe(200);
    const finalAgent = await app.request("http://localhost/api/agents/scoped-protected-agent", { headers: { "x-orgops-runner-token": scoped.runner.token } });
    expect(finalAgent.status).toBe(200);
    const finalBody = (await finalAgent.json()) as typeof protectedValues;
    expect(finalBody.agentRole).toBe(protectedValues.agentRole);
    expect(finalBody.visibility).toBe(protectedValues.visibility);
    expect(finalBody.ownerHumanId).toBe(protectedValues.ownerHumanId);
    expect(finalBody.allowOwnerHumanSecrets).toBe(protectedValues.allowOwnerHumanSecrets);
    expect(finalBody.additionalSkillRoots).toEqual(protectedValues.additionalSkillRoots);
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("protects the skills listing by authentication while allowing runner discovery", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({ db, dataDir, adminUser: "admin", adminPass: "admin", runnerToken: "global-token" });
    const unauthenticated = await app.request("http://localhost/api/skills");
    expect(unauthenticated.status).toBe(401);

    const login = await app.request("http://localhost/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    const cookie = login.headers.get("set-cookie") ?? "";
    expect((await app.request("http://localhost/api/skills", { headers: { cookie } })).status).toBe(200);
    expect((await app.request("http://localhost/api/skills", { headers: { "x-orgops-runner-token": "global-token" } })).status).toBe(200);
    expect((await app.request("http://localhost/api/skills", { headers: { "x-orgops-runner-token": "global-token", cookie } })).status).toBe(200);

    const inviteRes = await app.request("http://localhost/api/agent-invites", {
      method: "POST", headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ agentName: "scoped-skills-agent", visibility: "PRIVATE", channelIds: [] }),
    });
    const invite = (await inviteRes.json()) as { inviteLink: string };
    const inviteToken = decodeURIComponent(invite.inviteLink.split("/public/")[1] ?? "");
    const redeemRes = await app.request(`http://localhost/api/agent-invites/public/${encodeURIComponent(inviteToken)}/redeem`, { method: "POST" });
    const redeemed = (await redeemRes.json()) as { runner: { token: string } };
    expect((await app.request("http://localhost/api/skills", { headers: { "x-orgops-runner-token": redeemed.runner.token } })).status).toBe(200);
    expect((await app.request("http://localhost/api/skills", { headers: { "x-orgops-runner-token": redeemed.runner.token, cookie } })).status).toBe(200);
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("rejects events targeting an agent not subscribed to the channel with 400", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-api-"));
    const db = openDb(":memory:");
    const { app } = createApp({ db, dataDir, adminUser: "admin", adminPass: "admin", runnerToken: "global-token" });
    const headers = { "content-type": "application/json", "x-orgops-runner-token": "global-token" };

    const channelRes = await app.request("http://localhost/api/channels", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "target-check", kind: "GROUP" }),
    });
    const channel = (await channelRes.json()) as { id: string };

    // Targeting an unsubscribed agent must fail with 400
    const badRes = await app.request("http://localhost/api/events", {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "message.created",
        source: "human:admin",
        channelId: channel.id,
        payload: { text: "hey outsider", targetAgentName: "outsider-agent" },
      }),
    });
    expect(badRes.status).toBe(400);
    const badBody = (await badRes.json()) as { error: string };
    expect(badBody.error).toContain("outsider-agent");

    // Targeting via targetAgentNames must also fail when any agent is not subscribed
    const badListRes = await app.request("http://localhost/api/events", {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "message.created",
        source: "human:admin",
        channelId: channel.id,
        payload: { text: "hey team", targetAgentNames: ["outsider-agent"] },
      }),
    });
    expect(badListRes.status).toBe(400);

    // Create and subscribe the agent, then retry -> succeeds
    const createAgentRes = await app.request("http://localhost/api/agents", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "outsider-agent",
        modelId: "openai:gpt-4o-mini",
        workspacePath: join(dataDir, "outsider"),
      }),
    });
    expect(createAgentRes.status).toBe(201);
    const subRes = await app.request(`http://localhost/api/channels/${channel.id}/subscribe`, {
      method: "POST",
      headers,
      body: JSON.stringify({ subscriberType: "AGENT", subscriberId: "outsider-agent" }),
    });
    expect(subRes.status).toBe(200);
    const okRes = await app.request("http://localhost/api/events", {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "message.created",
        source: "human:admin",
        channelId: channel.id,
        payload: { text: "hey subscribed", targetAgentName: "outsider-agent" },
      }),
    });
    expect(okRes.status).toBe(201);
    rmSync(dataDir, { recursive: true, force: true });
  });
});
