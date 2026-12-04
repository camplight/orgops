import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "@orgops/db";
import { createApp } from "../app";

describe("skills API and wrapped agent invite skill bootstrap (M1)", () => {
  it("exposes GET /api/skills/:name and /files/* to scoped runner tokens and preserves invite enabledSkills", async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "orgops-skills-api-"));
    const dataDir = join(projectRoot, ".orgops-data");
    const skillDir = join(projectRoot, "skills", "coordination");
    mkdirSync(join(skillDir, "assets"), { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: coordination\ndescription: Team coordination skill\n---\n# Coordination\nFollow team handoffs.",
      "utf8",
    );
    writeFileSync(join(skillDir, "assets", "helper.sh"), "#!/bin/sh\necho ok\n", "utf8");

    const db = openDb(":memory:");
    const runnerToken = "runner-skills-token";
    const engine = createApp({
      db,
      dataDir,
      projectRoot,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken,
      systemAgentModel: "",
    });
    const loginRes = await engine.app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    const cookie = loginRes.headers.get("set-cookie")?.split(";")[0] ?? "";

    try {
      // Create invite with enabledSkills: ["coordination"]
      const inviteRes = await engine.app.request("http://localhost/api/agent-invites", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          agentName: "remote-worker",
          enabledSkills: ["coordination"],
        }),
      });
      expect(inviteRes.status).toBe(201);
      const invite = (await inviteRes.json()) as { inviteLink: string; enabledSkills: string[] };
      expect(invite.enabledSkills).toEqual(["coordination"]);

      const token = invite.inviteLink.split("/").pop() ?? "";
      const redeemRes = await engine.app.request(
        `http://localhost/api/agent-invites/public/${token}/redeem`,
        { method: "POST" },
      );
      expect(redeemRes.status).toBe(200);
      const redeemed = (await redeemRes.json()) as {
        runner: { token: string };
        agent: { enabledSkills: string[] };
        bootstrap: { skills: { enabledSkills: string[]; detailEndpointTemplate: string } };
      };
      expect(redeemed.agent.enabledSkills).toEqual(["coordination"]);
      expect(redeemed.bootstrap.skills.enabledSkills).toEqual(["coordination"]);

      const scopedHeaders = { "x-orgops-runner-token": redeemed.runner.token };
      // Scoped runner fetches skill detail + asset file
      const detailRes = await engine.app.request("http://localhost/api/skills/coordination", {
        headers: scopedHeaders,
      });
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as {
        name: string;
        skillMarkdown: string;
        files: Array<{ path: string; size: number }>;
      };
      expect(detail.name).toBe("coordination");
      expect(detail.skillMarkdown).toContain("Follow team handoffs.");
      expect(detail.files.map((f) => f.path).sort()).toEqual(["SKILL.md", "assets/helper.sh"]);

      const fileRes = await engine.app.request(
        "http://localhost/api/skills/coordination/files/assets/helper.sh",
        { headers: scopedHeaders },
      );
      expect(fileRes.status).toBe(200);
      expect(await fileRes.text()).toContain("echo ok");

      // Path traversal must be rejected
      const traversalRes = await engine.app.request(
        "http://localhost/api/skills/coordination/files/..%2F..%2Fpackage.json",
        { headers: scopedHeaders },
      );
      expect(traversalRes.status).toBe(400);
    } finally {
      db.close();
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});
