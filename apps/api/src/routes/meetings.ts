import type { Hono } from "hono";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { AccessControl, RequestUser } from "./access";
import {
  detectMeetingPlatform,
  extractWebhookTranscriptChunks,
  normalizeWebhookStatus,
  providerJoinMeeting,
  providerLeaveMeeting,
  providerSendMeetingChat,
  providerSpeakInMeeting,
  resolveMeetingProvider,
  type MeetingSession,
} from "../meeting-bridge";

type MeetingRoutesDeps = {
  jsonResponse: (c: any, data: unknown, status?: number) => Response;
  insertEvent: (input: any) => any;
  access: AccessControl;
  baseUrlFallback: string;
  fetchImpl?: typeof fetch;
  /** Optional resolver returning OrgOps public secrets (e.g. ATTENDEE_API_URL, ATTENDEE_API_KEY) as live fallback. */
  resolveProviderEnv?: () => Record<string, string | undefined>;
};

function requestSource(user: RequestUser | undefined): string {
  if (user?.sourceAgentName) return `agent:${user.sourceAgentName}`;
  if (user?.username && user.username !== "runner") return `human:${user.username}`;
  return "system:runner";
}

function resolvePublicBaseUrl(c: any, fallback: string): string {
  const forwardedProto = c.req.header("x-forwarded-proto");
  const forwardedHost = c.req.header("x-forwarded-host");
  if (forwardedHost) {
    const host = forwardedHost.split(",")[0]?.trim();
    if (host) {
      const proto = forwardedProto?.trim() || "https";
      return `${proto}://${host.replace(/\/+$/, "")}`;
    }
  }
  try {
    const url = new URL(c.req.url);
    if (url.host) return `${url.protocol}//${url.host}`;
  } catch {
    // ignore
  }
  return fallback.replace(/\/+$/, "");
}

function safeSecretEqual(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function toPublicSession(session: MeetingSession) {
  const { webhookSecret: _secret, ...rest } = session;
  return rest;
}

export function registerMeetingRoutes(app: Hono<any>, deps: MeetingRoutesDeps) {
  const { jsonResponse, insertEvent, access, baseUrlFallback, fetchImpl, resolveProviderEnv } = deps;
  const sessions = new Map<string, MeetingSession>();
  const providerEnv = () => ({
    ...(resolveProviderEnv ? resolveProviderEnv() : {}),
    ...process.env,
  });

  app.get("/api/meetings", (c) => {
    const user = c.get("user") as RequestUser | undefined;
    if (!user) return jsonResponse(c, { error: "Unauthorized" }, 401);
    const channelFilter = (c.req.query("channelId") ?? "").trim();
    const visible = [...sessions.values()]
      .filter((s) => (!channelFilter || s.channelId === channelFilter))
      .filter((s) => access.canViewChannel(user, s.channelId))
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(toPublicSession);
    return jsonResponse(c, {
      activeProvider: resolveMeetingProvider(undefined, providerEnv()),
      sessions: visible,
    });
  });

  app.post("/api/meetings/join", async (c) => {
    const user = c.get("user") as RequestUser | undefined;
    if (!user) return jsonResponse(c, { error: "Unauthorized" }, 401);

    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const channelId = typeof body.channelId === "string" ? body.channelId.trim() : "";
    const meetingUrlRaw = typeof body.meetingUrl === "string" ? body.meetingUrl.trim() : "";
    const botName =
      typeof body.botName === "string" && body.botName.trim()
        ? body.botName.trim()
        : "OrgOps Meeting Agent";
    const provider = typeof body.provider === "string" ? body.provider.trim() : undefined;
    const agentName =
      typeof body.agentName === "string" && body.agentName.trim()
        ? body.agentName.trim()
        : undefined;

    if (!channelId) return jsonResponse(c, { error: "channelId is required" }, 400);
    if (!access.canPostToChannel(user, channelId)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }

    const detected = detectMeetingPlatform(meetingUrlRaw);
    if (!detected.ok) {
      return jsonResponse(c, { error: detected.error }, 400);
    }

    const id = randomUUID();
    const webhookSecret = randomBytes(24).toString("hex");
    const env = providerEnv();
    const effectiveProvider = resolveMeetingProvider(provider, env);
    let webhookBase = (
      env.ORGOPS_MEETING_WEBHOOK_BASE_URL ||
      env.ORGOPS_PUBLIC_URL ||
      resolvePublicBaseUrl(c, baseUrlFallback)
    )
      .trim()
      .replace(/\/+$/, "");
    // When both Attendee and OrgOps run locally, Attendee inside Docker reaches the host via host.docker.internal.
    if (
      effectiveProvider === "attendee" &&
      /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(webhookBase) &&
      /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test((env.ATTENDEE_API_URL ?? "").trim())
    ) {
      webhookBase = webhookBase.replace(/\/\/(127\.0\.0\.1|localhost)/i, "//host.docker.internal");
    }
    const webhookUrl = `${webhookBase}/api/meetings/webhook/${encodeURIComponent(id)}`;

    let joined;
    try {
      joined = await providerJoinMeeting(
        {
          sessionId: id,
          meetingUrl: detected.normalizedUrl,
          platform: detected.platform,
          botName,
          webhookUrl,
          webhookSecret,
        },
        { provider, fetchImpl, env },
      );
    } catch (err) {
      return jsonResponse(
        c,
        { error: err instanceof Error ? err.message : "Failed to join meeting" },
        502,
      );
    }

    const now = Date.now();
    const session: MeetingSession = {
      id,
      channelId,
      meetingUrl: detected.normalizedUrl,
      platform: detected.platform,
      provider: joined.provider,
      providerBotId: joined.providerBotId,
      botName,
      agentName,
      status: joined.status,
      webhookSecret,
      createdBy: requestSource(user),
      createdAt: now,
      updatedAt: now,
    };
    sessions.set(id, session);

    insertEvent({
      type: "meeting.join.requested",
      source: requestSource(user),
      channelId,
      payload: {
        meetingId: id,
        meetingUrl: session.meetingUrl,
        platform: session.platform,
        provider: session.provider,
        botName: session.botName,
        ...(agentName ? { targetAgentName: agentName } : {}),
      },
    });
    insertEvent({
      type: "meeting.status.updated",
      source: "system:meeting-bridge",
      channelId,
      payload: {
        meetingId: id,
        platform: session.platform,
        provider: session.provider,
        status: session.status,
      },
    });

    return jsonResponse(
      c,
      {
        ok: true,
        session: toPublicSession(session),
        webhookUrl,
        webhookSecret,
      },
      201,
    );
  });

  app.post("/api/meetings/:id/chat", async (c) => {
    const user = c.get("user") as RequestUser | undefined;
    if (!user) return jsonResponse(c, { error: "Unauthorized" }, 401);
    const id = c.req.param("id");
    const session = sessions.get(id);
    if (!session) return jsonResponse(c, { error: "Meeting session not found" }, 404);
    if (!access.canPostToChannel(user, session.channelId)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) return jsonResponse(c, { error: "text is required" }, 400);

    try {
      await providerSendMeetingChat(session, text, { fetchImpl, env: providerEnv() });
    } catch (err) {
      return jsonResponse(
        c,
        { error: err instanceof Error ? err.message : "Failed to send meeting chat" },
        502,
      );
    }

    insertEvent({
      type: "meeting.chat.send",
      source: requestSource(user),
      channelId: session.channelId,
      payload: { meetingId: session.id, text },
    });
    return jsonResponse(c, { ok: true, meetingId: session.id });
  });

  app.post("/api/meetings/:id/speak", async (c) => {
    const user = c.get("user") as RequestUser | undefined;
    if (!user) return jsonResponse(c, { error: "Unauthorized" }, 401);
    const id = c.req.param("id");
    const session = sessions.get(id);
    if (!session) return jsonResponse(c, { error: "Meeting session not found" }, 404);
    if (!access.canPostToChannel(user, session.channelId)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const text = typeof body.text === "string" ? body.text.trim() : "";
    const voice = typeof body.voice === "string" && body.voice.trim() ? body.voice.trim() : undefined;
    if (!text) return jsonResponse(c, { error: "text is required" }, 400);

    try {
      await providerSpeakInMeeting(session, text, voice, { fetchImpl, env: providerEnv() });
    } catch (err) {
      return jsonResponse(
        c,
        { error: err instanceof Error ? err.message : "Failed to speak in meeting" },
        502,
      );
    }

    insertEvent({
      type: "meeting.speak.requested",
      source: requestSource(user),
      channelId: session.channelId,
      payload: { meetingId: session.id, text, ...(voice ? { voice } : {}) },
    });
    return jsonResponse(c, { ok: true, meetingId: session.id });
  });

  app.post("/api/meetings/:id/leave", async (c) => {
    const user = c.get("user") as RequestUser | undefined;
    if (!user) return jsonResponse(c, { error: "Unauthorized" }, 401);
    const id = c.req.param("id");
    const session = sessions.get(id);
    if (!session) return jsonResponse(c, { error: "Meeting session not found" }, 404);
    if (!access.canPostToChannel(user, session.channelId)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const reason = typeof body.reason === "string" ? body.reason.trim() : undefined;

    try {
      await providerLeaveMeeting(session, { fetchImpl, env: providerEnv() });
    } catch (err) {
      return jsonResponse(
        c,
        { error: err instanceof Error ? err.message : "Failed to leave meeting" },
        502,
      );
    }

    session.status = "ended";
    session.updatedAt = Date.now();
    session.endedAt = session.updatedAt;

    insertEvent({
      type: "meeting.leave.requested",
      source: requestSource(user),
      channelId: session.channelId,
      payload: { meetingId: session.id, ...(reason ? { reason } : {}) },
    });
    insertEvent({
      type: "meeting.status.updated",
      source: "system:meeting-bridge",
      channelId: session.channelId,
      payload: {
        meetingId: session.id,
        platform: session.platform,
        provider: session.provider,
        status: "ended",
        ...(reason ? { detail: reason } : {}),
      },
    });
    return jsonResponse(c, { ok: true, session: toPublicSession(session) });
  });

  // Public webhook endpoint authenticated via per-session secret token (header or query param)
  app.post("/api/meetings/webhook/:id", async (c) => {
    const id = c.req.param("id");
    const session = sessions.get(id);
    if (!session) return jsonResponse(c, { error: "Meeting session not found" }, 404);

    const token =
      c.req.header("x-orgops-meeting-secret")?.trim() ||
      c.req.query("token")?.trim() ||
      "";
    if (!token || !safeSecretEqual(session.webhookSecret, token)) {
      return jsonResponse(c, { error: "Invalid webhook token" }, 401);
    }

    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    let emitted = 0;

    // 1) Status transitions
    const rawStatus =
      body.status ??
      (body.data as any)?.status?.code ??
      (body.data as any)?.new_state ??
      (body.data as any)?.state;
    const nextStatus = normalizeWebhookStatus(rawStatus);
    if (nextStatus && nextStatus !== session.status) {
      session.status = nextStatus;
      session.updatedAt = Date.now();
      if (nextStatus === "ended" || nextStatus === "failed") {
        session.endedAt = session.updatedAt;
      }
      insertEvent({
        type: "meeting.status.updated",
        source: "system:meeting-bridge",
        channelId: session.channelId,
        payload: {
          meetingId: session.id,
          platform: session.platform,
          provider: session.provider,
          status: nextStatus,
        },
      });
      emitted += 1;
    }

    // 2) Live transcript utterances
    const chunks = extractWebhookTranscriptChunks(body);
    for (const chunk of chunks) {
      insertEvent({
        type: "meeting.transcript.chunk",
        source: `meeting:${session.platform}`,
        channelId: session.channelId,
        payload: {
          meetingId: session.id,
          platform: session.platform,
          speaker: chunk.speaker,
          text: chunk.text,
          ...(chunk.timestampMs !== undefined ? { timestampMs: chunk.timestampMs } : {}),
          ...(chunk.isFinal !== undefined ? { isFinal: chunk.isFinal } : {}),
          ...(chunk.language ? { language: chunk.language } : {}),
        },
      });
      emitted += 1;
    }

    return jsonResponse(c, { ok: true, emitted, status: session.status });
  });
}
