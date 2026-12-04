import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ATTENDEE_REPO_URL = "https://github.com/attendee-labs/attendee.git";
const COMPOSE_FILE = "dev.docker-compose.yaml";
const APP_SERVICE = "attendee-app-local";

const apiUrl = (process.env.ORGOPS_API_URL || "http://127.0.0.1:8787").replace(/\/+$/, "");
const runnerToken = (process.env.ORGOPS_RUNNER_TOKEN || "").trim();

function parseArgs(argv: string[]) {
  const [command = "status", ...rest] = argv;
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token?.startsWith("--")) continue;
    const key = token.slice(2);
    const next = rest[i + 1];
    if (next && !next.startsWith("--")) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = "true";
    }
  }
  return { command, flags };
}

function defaultInstallDir(): string {
  const ws = (process.env.ORGOPS_AGENT_WORKSPACE || "").trim();
  return ws ? path.resolve(ws, "attendee") : path.resolve(process.cwd(), "attendee");
}

function runCmd(
  cmd: string,
  args: string[],
  opts: { cwd?: string; capture?: boolean; allowFail?: boolean } = {},
): { ok: boolean; status: number; stdout: string; stderr: string } {
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd,
    encoding: "utf8",
    stdio: opts.capture ? ["ignore", "pipe", "pipe"] : ["ignore", "inherit", "inherit"],
  });
  const status = res.status ?? 1;
  const stdout = String(res.stdout ?? "");
  const stderr = String(res.stderr ?? "");
  if (status !== 0 && !opts.allowFail) {
    const detail = opts.capture ? `\n${stderr || stdout}`.trim() : "";
    throw new Error(`Command failed (${status}): ${cmd} ${args.join(" ")}${detail ? `\n${detail}` : ""}`);
  }
  return { ok: status === 0, status, stdout, stderr };
}

function checkDocker(): { ok: boolean; error?: string } {
  const dockerInfo = runCmd("docker", ["info"], { capture: true, allowFail: true });
  if (!dockerInfo.ok) {
    return {
      ok: false,
      error:
        "Docker daemon is not running or `docker` is not installed. Start Docker Desktop / dockerd and retry.",
    };
  }
  const composeVer = runCmd("docker", ["compose", "version"], { capture: true, allowFail: true });
  if (!composeVer.ok) {
    return {
      ok: false,
      error: "`docker compose` plugin is unavailable. Install Docker Compose v2 and retry.",
    };
  }
  return { ok: true };
}

async function waitForHttp(url: string, timeoutMs = 60_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { method: "GET" });
      if (res.status < 500) return true;
    } catch {
      // keep polling
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  return false;
}

async function setOrgOpsPublicSecret(name: string, value: string): Promise<void> {
  if (!runnerToken) {
    throw new Error("Missing ORGOPS_RUNNER_TOKEN; cannot store secrets in OrgOps API.");
  }
  const res = await fetch(`${apiUrl}/api/secrets`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-orgops-runner-token": runnerToken,
    },
    body: JSON.stringify({
      name,
      value,
      scopeType: "public",
    }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Failed to store OrgOps secret ${name} (${res.status}): ${text}`);
  }
}

async function getOrgOpsMeetingStatus(): Promise<{ activeProvider?: string; reachable: boolean }> {
  if (!runnerToken) return { reachable: false };
  try {
    const res = await fetch(`${apiUrl}/api/meetings`, {
      headers: { "x-orgops-runner-token": runnerToken },
    });
    if (!res.ok) return { reachable: false };
    const data = (await res.json()) as { activeProvider?: string };
    return { reachable: true, activeProvider: data.activeProvider };
  } catch {
    return { reachable: false };
  }
}

function provisionAttendeeApiKey(
  installDir: string,
  orgName: string,
  projectName: string,
  keyName: string,
): { apiKey: string; projectId: string; keyId: string } {
  const py = [
    "import json",
    "from accounts.models import Organization",
    "from bots.models import Project, ApiKey",
    `org, _ = Organization.objects.get_or_create(name=${JSON.stringify(orgName)}, defaults={"centicredits": 100000000, "is_webhooks_enabled": True})`,
    "changed = False",
    "if org.centicredits < 1000000: org.centicredits = 100000000; changed = True",
    "if not org.is_webhooks_enabled: org.is_webhooks_enabled = True; changed = True",
    "if changed: org.save()",
    `project, _ = Project.objects.get_or_create(name=${JSON.stringify(projectName)}, organization=org)`,
    `key_obj, raw_key = ApiKey.create(project=project, name=${JSON.stringify(keyName)})`,
    'print("ORGOPS_ATTENDEE_KEY_JSON:" + json.dumps({"apiKey": raw_key, "projectId": project.object_id, "keyId": key_obj.object_id}))',
  ].join("\n");

  const res = runCmd(
    "docker",
    ["compose", "-f", COMPOSE_FILE, "exec", "-T", APP_SERVICE, "python", "manage.py", "shell", "-c", py],
    { cwd: installDir, capture: true },
  );

  const markerLine = res.stdout
    .split(/\r?\n/)
    .find((line) => line.includes("ORGOPS_ATTENDEE_KEY_JSON:"));
  if (!markerLine) {
    throw new Error(
      `Failed to parse generated Attendee API key from Django shell output.\nstdout: ${res.stdout.slice(0, 400)}\nstderr: ${res.stderr.slice(0, 400)}`,
    );
  }
  const jsonPart = markerLine.slice(markerLine.indexOf("ORGOPS_ATTENDEE_KEY_JSON:") + "ORGOPS_ATTENDEE_KEY_JSON:".length);
  return JSON.parse(jsonPart) as { apiKey: string; projectId: string; keyId: string };
}

async function cmdStatus(installDir: string, port: number) {
  const docker = checkDocker();
  const attendeeUrl = `http://127.0.0.1:${port}`;
  const repoPresent = fs.existsSync(path.join(installDir, COMPOSE_FILE));
  const envPresent = fs.existsSync(path.join(installDir, ".env"));
  let containerSummary = "";
  if (docker.ok && repoPresent) {
    const ps = runCmd("docker", ["compose", "-f", COMPOSE_FILE, "ps", "--format", "json"], {
      cwd: installDir,
      capture: true,
      allowFail: true,
    });
    containerSummary = ps.stdout.trim();
  }
  const attendeeReachable = await waitForHttp(attendeeUrl, 2500);
  const orgopsMeetings = await getOrgOpsMeetingStatus();
  console.log(
    JSON.stringify(
      {
        dockerOk: docker.ok,
        dockerError: docker.error ?? null,
        installDir,
        repoPresent,
        envPresent,
        attendeeUrl,
        attendeeReachable,
        orgopsActiveMeetingProvider: orgopsMeetings.activeProvider ?? null,
        containers: containerSummary ? containerSummary.split(/\r?\n/).filter(Boolean).length : 0,
      },
      null,
      2,
    ),
  );
}

async function cmdInstall(
  installDir: string,
  opts: {
    port: number;
    orgName: string;
    projectName: string;
    keyName: string;
    skipBuild: boolean;
    noSecrets: boolean;
  },
) {
  const docker = checkDocker();
  if (!docker.ok) throw new Error(docker.error);

  const gitCheck = runCmd("git", ["--version"], { capture: true, allowFail: true });
  if (!gitCheck.ok) {
    throw new Error("`git` is required to clone attendee-labs/attendee.");
  }

  // 1. Clone or reuse Attendee repository
  if (!fs.existsSync(path.join(installDir, COMPOSE_FILE))) {
    fs.mkdirSync(path.dirname(installDir), { recursive: true });
    console.log(`[setup-attendee] Cloning ${ATTENDEE_REPO_URL} into ${installDir}...`);
    runCmd("git", ["clone", "--depth", "1", ATTENDEE_REPO_URL, installDir]);
  } else {
    console.log(`[setup-attendee] Reusing existing Attendee checkout at ${installDir}`);
  }

  // 2. Build Docker image (first run takes ~3-5 minutes; run via shell_start for async progress)
  if (!opts.skipBuild) {
    console.log(`[setup-attendee] Building Attendee Docker image (${COMPOSE_FILE})...`);
    runCmd("docker", ["compose", "-f", COMPOSE_FILE, "build"], { cwd: installDir });
  }

  // 3. Generate .env if missing (never overwrite an existing .env)
  const envPath = path.join(installDir, ".env");
  if (!fs.existsSync(envPath)) {
    console.log("[setup-attendee] Generating Attendee .env via init_env.py...");
    const init = runCmd(
      "docker",
      ["compose", "-f", COMPOSE_FILE, "run", "--rm", "--no-deps", APP_SERVICE, "python", "init_env.py"],
      { cwd: installDir, capture: true },
    );
    fs.writeFileSync(envPath, init.stdout.trim() + "\n", "utf8");
  } else {
    console.log("[setup-attendee] Preserving existing Attendee .env");
  }

  // 4. Start Attendee services (postgres, redis, app, worker, scheduler)
  console.log("[setup-attendee] Starting Attendee services with Docker Compose...");
  runCmd("docker", ["compose", "-f", COMPOSE_FILE, "up", "-d"], { cwd: installDir });

  // 5. Run Django migrations (retry briefly while Postgres finishes initial boot)
  console.log("[setup-attendee] Running Django database migrations...");
  let migrated = false;
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    const mig = runCmd(
      "docker",
      ["compose", "-f", COMPOSE_FILE, "exec", "-T", APP_SERVICE, "python", "manage.py", "migrate", "--noinput"],
      { cwd: installDir, capture: true, allowFail: true },
    );
    if (mig.ok) {
      migrated = true;
      break;
    }
    lastErr = mig.stderr || mig.stdout;
    await new Promise((r) => setTimeout(r, 2500));
  }
  if (!migrated) {
    throw new Error(`Attendee migrations failed after retries:\n${String(lastErr ?? "")}`);
  }

  // 6. Wait for HTTP readiness
  const attendeeUrl = `http://127.0.0.1:${opts.port}`;
  console.log(`[setup-attendee] Waiting for Attendee HTTP server at ${attendeeUrl}...`);
  const ready = await waitForHttp(attendeeUrl, 60_000);
  if (!ready) {
    throw new Error(`Attendee did not become reachable at ${attendeeUrl} within 60s.`);
  }

  // 7. Provision Organization, Project, and API Key programmatically
  console.log("[setup-attendee] Provisioning Attendee organization, project, and API key...");
  const provisioned = provisionAttendeeApiKey(
    installDir,
    opts.orgName,
    opts.projectName,
    opts.keyName,
  );

  // 8. Wire credentials directly into OrgOps encrypted public secrets (no API restart needed!)
  let orgopsActiveProvider: string | null = null;
  if (!opts.noSecrets) {
    console.log("[setup-attendee] Storing ATTENDEE_API_URL, ATTENDEE_API_KEY, and ORGOPS_MEETING_PROVIDER in OrgOps public secrets...");
    await setOrgOpsPublicSecret("ATTENDEE_API_URL", attendeeUrl);
    await setOrgOpsPublicSecret("ATTENDEE_API_KEY", provisioned.apiKey);
    await setOrgOpsPublicSecret("ORGOPS_MEETING_PROVIDER", "attendee");
    const status = await getOrgOpsMeetingStatus();
    orgopsActiveProvider = status.activeProvider ?? null;
  }

  const redactedKey = `${provisioned.apiKey.slice(0, 4)}...${provisioned.apiKey.slice(-4)}`;
  console.log(
    JSON.stringify(
      {
        ok: true,
        installDir,
        attendeeUrl,
        projectId: provisioned.projectId,
        keyId: provisioned.keyId,
        apiKeyPreview: redactedKey,
        secretsStoredInOrgOps: !opts.noSecrets,
        orgopsActiveMeetingProvider: orgopsActiveProvider,
      },
      null,
      2,
    ),
  );
}

async function cmdProvisionKey(
  installDir: string,
  opts: { port: number; orgName: string; projectName: string; keyName: string; noSecrets: boolean },
) {
  const docker = checkDocker();
  if (!docker.ok) throw new Error(docker.error);
  const attendeeUrl = `http://127.0.0.1:${opts.port}`;
  const provisioned = provisionAttendeeApiKey(
    installDir,
    opts.orgName,
    opts.projectName,
    opts.keyName,
  );
  if (!opts.noSecrets) {
    await setOrgOpsPublicSecret("ATTENDEE_API_URL", attendeeUrl);
    await setOrgOpsPublicSecret("ATTENDEE_API_KEY", provisioned.apiKey);
    await setOrgOpsPublicSecret("ORGOPS_MEETING_PROVIDER", "attendee");
  }
  const status = await getOrgOpsMeetingStatus();
  console.log(
    JSON.stringify(
      {
        ok: true,
        attendeeUrl,
        projectId: provisioned.projectId,
        keyId: provisioned.keyId,
        apiKeyPreview: `${provisioned.apiKey.slice(0, 4)}...${provisioned.apiKey.slice(-4)}`,
        secretsStoredInOrgOps: !opts.noSecrets,
        orgopsActiveMeetingProvider: status.activeProvider ?? null,
      },
      null,
      2,
    ),
  );
}

async function cmdStop(installDir: string) {
  const docker = checkDocker();
  if (!docker.ok) throw new Error(docker.error);
  if (!fs.existsSync(path.join(installDir, COMPOSE_FILE))) {
    throw new Error(`No Attendee checkout found at ${installDir}`);
  }
  runCmd("docker", ["compose", "-f", COMPOSE_FILE, "down"], { cwd: installDir });
  console.log(JSON.stringify({ ok: true, stopped: true, installDir }, null, 2));
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  const installDir = path.resolve(flags.dir || defaultInstallDir());
  const port = Number(flags.port || "8000") || 8000;
  const orgName = flags.org || "OrgOps";
  const projectName = flags.project || "OrgOps Meetings";
  const keyName = flags["key-name"] || "orgops-meeting-agent";
  const skipBuild = flags["skip-build"] === "true";
  const noSecrets = flags["no-secrets"] === "true";

  if (command === "status") {
    await cmdStatus(installDir, port);
    return;
  }
  if (command === "install") {
    await cmdInstall(installDir, {
      port,
      orgName,
      projectName,
      keyName,
      skipBuild,
      noSecrets,
    });
    return;
  }
  if (command === "provision-key") {
    await cmdProvisionKey(installDir, {
      port,
      orgName,
      projectName,
      keyName,
      noSecrets,
    });
    return;
  }
  if (command === "stop") {
    await cmdStop(installDir);
    return;
  }

  console.error(
    "Usage: setup-attendee.ts <status|install|provision-key|stop> [--dir <path>] [--port 8000] [--skip-build] [--no-secrets]",
  );
  process.exit(1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
