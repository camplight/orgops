import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../app";
import {
  detectMeetingPlatform,
  extractWebhookTranscriptChunks,
  providerJoinMeeting,
} from "../meeting-bridge";

const tempDirs: string[] = [];
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function setupApi() {
  const dir = mkdtempSync(join(tmpdir(), "orgops-meetings-test-"));
  tempDirs.push(dir);
  const instance = createApp({
    dbPath: join(dir, "orgops.db"),
    dataDir: dir,
    runnerToken: "runner-tok",
  });
  cleanups.push(() => {
    instance.recurringScheduler?.stop();
    instance.eventRetention?.stop();
    instance.db.close();
  });

  const loginRes = await instance.app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "admin" }),
  });
  const cookie = loginRes.headers.get("set-cookie")?.split(";")[0] ?? "";
  return { app: instance.app, cookie };
}

describe("Google Meet & Microsoft Teams meeting bridge (B2)", () => {
  it("detects Google Meet and Microsoft Teams URLs and rejects unsupported links", () => {
    expect(detectMeetingPlatform("https://meet.google.com/abc-defg-hij")).toMatchObject({
      ok: true,
      platform: "google_meet",
    });
    expect(
      detectMeetingPlatform("https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0"),
    ).toMatchObject({
      ok: true,
      platform: "microsoft_teams",
    });
    expect(detectMeetingPlatform("https://teams.live.com/meet/938472934")).toMatchObject({
      ok: true,
      platform: "microsoft_teams",
    });
    expect(detectMeetingPlatform("https://example.com/not-a-meeting").ok).toBe(false);
  });

  it("extracts transcript chunks from Recall.ai, Attendee, and direct webhook formats", () => {
    expect(
      extractWebhookTranscriptChunks({
        data: {
          data: {
            participant: { name: "Dany" },
            words: [{ text: "Let's" }, { text: "ship" }, { text: "it." }],
          },
        },
      }),
    ).toEqual([{ speaker: "Dany", text: "Let's ship it.", isFinal: true }]);

    expect(
      extractWebhookTranscriptChunks({
        data: {
          speaker_name: "Boris",
          transcription: { transcript: "Sounds great!" },
        },
      }),
    ).toEqual([{ speaker: "Boris", text: "Sounds great!", isFinal: true }]);
  });

  it("joins Recall.ai and Attendee providers via HTTP with webhook URLs", async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? "{}")),
      });
      return new Response(JSON.stringify({ id: "ext-bot-99" }), { status: 200 });
    };

    const recall = await providerJoinMeeting(
      {
        sessionId: "sess-1",
        meetingUrl: "https://meet.google.com/abc-defg-hij",
        platform: "google_meet",
        botName: "OrgOps Bot",
        webhookUrl: "https://orgops.example/api/meetings/webhook/sess-1",
        webhookSecret: "sec-123",
      },
      {
        provider: "recall",
        env: { RECALL_API_KEY: "rk_test", RECALL_REGION: "eu-central-1" },
        fetchImpl: mockFetch,
      },
    );
    expect(recall).toEqual({
      provider: "recall",
      providerBotId: "ext-bot-99",
      status: "joining",
    });
    expect(calls[0].url).toBe("https://eu-central-1.recall.ai/api/v1/bot/");
    expect(calls[0].headers.authorization).toBe("Token rk_test");

    const attendee = await providerJoinMeeting(
      {
        sessionId: "sess-2",
        meetingUrl: "https://teams.microsoft.com/l/meetup-join/19%3ameeting/0",
        platform: "microsoft_teams",
        botName: "OrgOps Teams Bot",
        webhookUrl: "https://orgops.example/api/meetings/webhook/sess-2",
        webhookSecret: "sec-456",
      },
      {
        provider: "attendee",
        env: { ATTENDEE_API_URL: "https://attendee.internal", ATTENDEE_API_KEY: "ak_test" },
        fetchImpl: mockFetch,
      },
    );
    expect(attendee.provider).toBe("attendee");
    expect(calls[1].url).toBe("https://attendee.internal/api/v1/bots");
  });

  it("handles full join -> webhook transcript -> chat/speak -> leave lifecycle through OrgOps API", async () => {
    const { app, cookie } = await setupApi();

    const chRes = await app.request("/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "daily-standup", visibility: "PUBLIC" }),
    });
    const channel = (await chRes.json()) as { id: string };

    // Join a Microsoft Teams call in stub mode
    const joinRes = await app.request("/api/meetings/join", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        channelId: channel.id,
        meetingUrl: "https://teams.microsoft.com/l/meetup-join/19%3ameeting_123/0",
        botName: "OrgOps Standup Agent",
        provider: "stub",
      }),
    });
    expect(joinRes.status).toBe(201);
    const joined = (await joinRes.json()) as {
      session: { id: string; platform: string; status: string };
      webhookSecret: string;
    };
    expect(joined.session.platform).toBe("microsoft_teams");
    expect(joined.session.status).toBe("in_call");

    // Unauthorized webhook rejected
    const badHook = await app.request(`/api/meetings/webhook/${joined.session.id}?token=wrong`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ speaker: "Alice", text: "Hi" }),
    });
    expect(badHook.status).toBe(401);

    // Authorized webhook streams transcript into the channel!
    const okHook = await app.request(
      `/api/meetings/webhook/${joined.session.id}?token=${encodeURIComponent(joined.webhookSecret)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ speaker: "Alice", text: "Can OrgOps summarize yesterday's deploy?" }),
      },
    );
    expect(okHook.status).toBe(200);

    // Send chat and speak
    const chatRes = await app.request(`/api/meetings/${joined.session.id}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ text: "Yesterday's deploy passed with zero errors." }),
    });
    expect(chatRes.status).toBe(200);

    const speakRes = await app.request(`/api/meetings/${joined.session.id}/speak`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ text: "All checks green!" }),
    });
    expect(speakRes.status).toBe(200);

    // Leave call
    const leaveRes = await app.request(`/api/meetings/${joined.session.id}/leave`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ reason: "Standup finished" }),
    });
    expect(leaveRes.status).toBe(200);
    const left = (await leaveRes.json()) as { session: { status: string } };
    expect(left.session.status).toBe("ended");

    // Verify all meeting events landed in the channel log
    const eventsRes = await app.request(`/api/events?channelId=${encodeURIComponent(channel.id)}`, {
      headers: { cookie },
    });
    const events = (await eventsRes.json()) as Array<{ type: string; payload: any }>;
    const types = events.map((e) => e.type);
    expect(types).toContain("meeting.join.requested");
    expect(types).toContain("meeting.transcript.chunk");
    expect(types).toContain("meeting.chat.send");
    expect(types).toContain("meeting.speak.requested");
    expect(types).toContain("meeting.leave.requested");
  });

  it("resolves Attendee credentials live from OrgOps public secrets without API restart", async () => {
    const prevKey = process.env.ORGOPS_MASTER_KEY;
    process.env.ORGOPS_MASTER_KEY = Buffer.alloc(32, 9).toString("base64");
    cleanups.push(() => {
      if (prevKey === undefined) delete process.env.ORGOPS_MASTER_KEY;
      else process.env.ORGOPS_MASTER_KEY = prevKey;
    });

    const { app, cookie } = await setupApi();

    // Initially no Attendee secret -> defaults to stub
    const beforeRes = await app.request("/api/meetings", { headers: { cookie } });
    expect(beforeRes.status).toBe(200);
    const beforeJson = (await beforeRes.json()) as { activeProvider: string };
    expect(beforeJson.activeProvider).toBe("stub");

    // Agent saves Attendee credentials into OrgOps encrypted public secrets
    for (const [name, value] of [
      ["ATTENDEE_API_URL", "http://127.0.0.1:8000"],
      ["ATTENDEE_API_KEY", "att_live_agent_setup_key"],
    ]) {
      const sRes = await app.request("/api/secrets", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ name, value, scopeType: "public" }),
      });
      expect(sRes.status).toBe(201);
    }

    // Immediately active without API restart!
    const afterRes = await app.request("/api/meetings", { headers: { cookie } });
    expect(afterRes.status).toBe(200);
    const afterJson = (await afterRes.json()) as { activeProvider: string };
    expect(afterJson.activeProvider).toBe("attendee");
  });
});
