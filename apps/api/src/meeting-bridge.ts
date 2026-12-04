export type MeetingPlatform = "google_meet" | "microsoft_teams";
export type MeetingProviderKind = "recall" | "attendee" | "custom-webhook" | "stub";
export type MeetingSessionStatus =
  | "joining"
  | "in_waiting_room"
  | "in_call"
  | "leaving"
  | "ended"
  | "failed";

export type MeetingSession = {
  id: string;
  channelId: string;
  meetingUrl: string;
  platform: MeetingPlatform;
  provider: MeetingProviderKind;
  providerBotId: string;
  botName: string;
  agentName?: string;
  status: MeetingSessionStatus;
  webhookSecret: string;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  endedAt?: number | null;
  lastError?: string | null;
};

export type MeetingProviderJoinInput = {
  sessionId: string;
  meetingUrl: string;
  platform: MeetingPlatform;
  botName: string;
  webhookUrl: string;
  webhookSecret: string;
};

export type MeetingProviderConfig = {
  provider?: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
};

export function detectMeetingPlatform(rawUrl: string): {
  ok: true;
  platform: MeetingPlatform;
  normalizedUrl: string;
} | {
  ok: false;
  error: string;
} {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: "meetingUrl must be a valid https:// URL." };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, error: "meetingUrl must use http(s)." };
  }
  const host = parsed.hostname.toLowerCase();
  if (host === "meet.google.com") {
    return { ok: true, platform: "google_meet", normalizedUrl: parsed.toString() };
  }
  if (
    host === "teams.microsoft.com" ||
    host === "teams.live.com" ||
    host.endsWith(".teams.microsoft.com")
  ) {
    return { ok: true, platform: "microsoft_teams", normalizedUrl: parsed.toString() };
  }
  return {
    ok: false,
    error:
      "Unsupported meeting URL. Expected a Google Meet (meet.google.com) or Microsoft Teams (teams.microsoft.com / teams.live.com) link.",
  };
}

export function resolveMeetingProvider(
  explicit?: string,
  env: Record<string, string | undefined> = process.env,
): MeetingProviderKind {
  const normalized = (explicit ?? env.ORGOPS_MEETING_PROVIDER ?? "").trim().toLowerCase();
  if (normalized === "recall" || normalized === "recall.ai") return "recall";
  if (normalized === "attendee") return "attendee";
  if (normalized === "custom" || normalized === "custom-webhook" || normalized === "webhook") {
    return "custom-webhook";
  }
  if (normalized === "stub") return "stub";
  if (env.ORGOPS_MEETING_STUB === "1") return "stub";
  if (env.ATTENDEE_API_URL?.trim() && env.ATTENDEE_API_KEY?.trim()) return "attendee";
  if (env.RECALL_API_KEY?.trim()) return "recall";
  if (env.MEETING_BRIDGE_URL?.trim()) return "custom-webhook";
  return "stub";
}

function recallBaseUrl(env: Record<string, string | undefined>): string {
  const region = (env.RECALL_REGION ?? "us-west-2").trim();
  const override = env.RECALL_API_URL?.trim();
  return (override || `https://${region}.recall.ai/api/v1`).replace(/\/+$/, "");
}

export async function providerJoinMeeting(
  input: MeetingProviderJoinInput,
  config: MeetingProviderConfig = {},
): Promise<{ provider: MeetingProviderKind; providerBotId: string; status: MeetingSessionStatus }> {
  const env = config.env ?? process.env;
  const fetchImpl = config.fetchImpl ?? fetch;
  const provider = resolveMeetingProvider(config.provider, env);

  if (provider === "stub") {
    return {
      provider: "stub",
      providerBotId: `stub-bot-${input.sessionId.slice(0, 8)}`,
      status: "in_call",
    };
  }

  if (provider === "recall") {
    const apiKey = env.RECALL_API_KEY?.trim();
    if (!apiKey) throw new Error("RECALL_API_KEY is required for the Recall.ai meeting provider.");
    const res = await fetchImpl(`${recallBaseUrl(env)}/bot/`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Token ${apiKey}`,
      },
      body: JSON.stringify({
        meeting_url: input.meetingUrl,
        bot_name: input.botName,
        recording_config: {
          transcript: { provider: { meeting_captions: {} } },
          realtime_endpoints: [
            {
              type: "webhook",
              url: `${input.webhookUrl}?token=${encodeURIComponent(input.webhookSecret)}`,
              events: ["transcript.data", "bot.status_change"],
            },
          ],
        },
      }),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`Recall.ai join failed (${res.status}): ${txt.slice(0, 400)}`);
    }
    const data = (await res.json()) as { id?: string };
    return {
      provider: "recall",
      providerBotId: String(data.id ?? input.sessionId),
      status: "joining",
    };
  }

  if (provider === "attendee") {
    const baseUrl = env.ATTENDEE_API_URL?.trim().replace(/\/+$/, "");
    const apiKey = env.ATTENDEE_API_KEY?.trim();
    if (!baseUrl || !apiKey) {
      throw new Error("ATTENDEE_API_URL and ATTENDEE_API_KEY are required for the Attendee provider.");
    }
    const res = await fetchImpl(`${baseUrl}/api/v1/bots`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Token ${apiKey}`,
      },
      body: JSON.stringify({
        meeting_url: input.meetingUrl,
        bot_name: input.botName,
        webhooks: [
          {
            url: `${input.webhookUrl}?token=${encodeURIComponent(input.webhookSecret)}`,
            triggers: ["bot.state_change", "transcript.update"],
          },
        ],
      }),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`Attendee join failed (${res.status}): ${txt.slice(0, 400)}`);
    }
    const data = (await res.json()) as { id?: string };
    return {
      provider: "attendee",
      providerBotId: String(data.id ?? input.sessionId),
      status: "joining",
    };
  }

  // custom-webhook
  const bridgeUrl = env.MEETING_BRIDGE_URL?.trim().replace(/\/+$/, "");
  if (!bridgeUrl) {
    throw new Error("MEETING_BRIDGE_URL is required for the custom-webhook meeting provider.");
  }
  const token = env.MEETING_BRIDGE_TOKEN?.trim();
  const res = await fetchImpl(`${bridgeUrl}/join`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      sessionId: input.sessionId,
      meetingUrl: input.meetingUrl,
      platform: input.platform,
      botName: input.botName,
      webhookUrl: input.webhookUrl,
      webhookSecret: input.webhookSecret,
    }),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`Custom meeting bridge join failed (${res.status}): ${txt.slice(0, 400)}`);
  }
  const data = (await res.json().catch(() => ({}))) as { botId?: string; id?: string };
  return {
    provider: "custom-webhook",
    providerBotId: String(data.botId ?? data.id ?? input.sessionId),
    status: "joining",
  };
}

export async function providerSendMeetingChat(
  session: MeetingSession,
  text: string,
  config: MeetingProviderConfig = {},
): Promise<void> {
  const env = config.env ?? process.env;
  const fetchImpl = config.fetchImpl ?? fetch;

  if (session.provider === "stub") return;

  if (session.provider === "recall") {
    const apiKey = env.RECALL_API_KEY?.trim();
    if (!apiKey) throw new Error("RECALL_API_KEY is required.");
    const res = await fetchImpl(
      `${recallBaseUrl(env)}/bot/${encodeURIComponent(session.providerBotId)}/send_chat_message/`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Token ${apiKey}`,
        },
        body: JSON.stringify({ message: text }),
      },
    );
    if (!res.ok) {
      throw new Error(`Recall.ai send_chat_message failed (${res.status})`);
    }
    return;
  }

  if (session.provider === "attendee") {
    const baseUrl = env.ATTENDEE_API_URL?.trim().replace(/\/+$/, "");
    const apiKey = env.ATTENDEE_API_KEY?.trim();
    if (!baseUrl || !apiKey) throw new Error("ATTENDEE_API_URL/ATTENDEE_API_KEY required.");
    const res = await fetchImpl(
      `${baseUrl}/api/v1/bots/${encodeURIComponent(session.providerBotId)}/send_chat_message`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Token ${apiKey}`,
        },
        body: JSON.stringify({ text }),
      },
    );
    if (!res.ok) throw new Error(`Attendee send_chat_message failed (${res.status})`);
    return;
  }

  const bridgeUrl = env.MEETING_BRIDGE_URL?.trim().replace(/\/+$/, "");
  if (!bridgeUrl) throw new Error("MEETING_BRIDGE_URL is required.");
  const token = env.MEETING_BRIDGE_TOKEN?.trim();
  const res = await fetchImpl(
    `${bridgeUrl}/sessions/${encodeURIComponent(session.providerBotId)}/chat`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ text }),
    },
  );
  if (!res.ok) throw new Error(`Custom bridge chat failed (${res.status})`);
}

export async function providerSpeakInMeeting(
  session: MeetingSession,
  text: string,
  voice: string | undefined,
  config: MeetingProviderConfig = {},
): Promise<void> {
  const env = config.env ?? process.env;
  const fetchImpl = config.fetchImpl ?? fetch;

  if (session.provider === "stub") return;

  if (session.provider === "attendee") {
    const baseUrl = env.ATTENDEE_API_URL?.trim().replace(/\/+$/, "");
    const apiKey = env.ATTENDEE_API_KEY?.trim();
    if (!baseUrl || !apiKey) throw new Error("ATTENDEE_API_URL/ATTENDEE_API_KEY required.");
    const res = await fetchImpl(
      `${baseUrl}/api/v1/bots/${encodeURIComponent(session.providerBotId)}/speak`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Token ${apiKey}`,
        },
        body: JSON.stringify({ text, ...(voice ? { voice } : {}) }),
      },
    );
    if (!res.ok) throw new Error(`Attendee speak failed (${res.status})`);
    return;
  }

  if (session.provider === "recall") {
    // Recall.ai supports output_audio (base64 mp3) or chat fallback if no TTS endpoint is wired
    await providerSendMeetingChat(session, text, config);
    return;
  }

  const bridgeUrl = env.MEETING_BRIDGE_URL?.trim().replace(/\/+$/, "");
  if (!bridgeUrl) throw new Error("MEETING_BRIDGE_URL is required.");
  const token = env.MEETING_BRIDGE_TOKEN?.trim();
  const res = await fetchImpl(
    `${bridgeUrl}/sessions/${encodeURIComponent(session.providerBotId)}/speak`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ text, ...(voice ? { voice } : {}) }),
    },
  );
  if (!res.ok) throw new Error(`Custom bridge speak failed (${res.status})`);
}

export async function providerLeaveMeeting(
  session: MeetingSession,
  config: MeetingProviderConfig = {},
): Promise<void> {
  const env = config.env ?? process.env;
  const fetchImpl = config.fetchImpl ?? fetch;

  if (session.provider === "stub") return;

  if (session.provider === "recall") {
    const apiKey = env.RECALL_API_KEY?.trim();
    if (!apiKey) throw new Error("RECALL_API_KEY is required.");
    const res = await fetchImpl(
      `${recallBaseUrl(env)}/bot/${encodeURIComponent(session.providerBotId)}/leave_call/`,
      {
        method: "POST",
        headers: { authorization: `Token ${apiKey}` },
      },
    );
    if (!res.ok) throw new Error(`Recall.ai leave_call failed (${res.status})`);
    return;
  }

  if (session.provider === "attendee") {
    const baseUrl = env.ATTENDEE_API_URL?.trim().replace(/\/+$/, "");
    const apiKey = env.ATTENDEE_API_KEY?.trim();
    if (!baseUrl || !apiKey) throw new Error("ATTENDEE_API_URL/ATTENDEE_API_KEY required.");
    const res = await fetchImpl(
      `${baseUrl}/api/v1/bots/${encodeURIComponent(session.providerBotId)}/leave`,
      {
        method: "POST",
        headers: { authorization: `Token ${apiKey}` },
      },
    );
    if (!res.ok) throw new Error(`Attendee leave failed (${res.status})`);
    return;
  }

  const bridgeUrl = env.MEETING_BRIDGE_URL?.trim().replace(/\/+$/, "");
  if (!bridgeUrl) throw new Error("MEETING_BRIDGE_URL is required.");
  const token = env.MEETING_BRIDGE_TOKEN?.trim();
  const res = await fetchImpl(
    `${bridgeUrl}/sessions/${encodeURIComponent(session.providerBotId)}/leave`,
    {
      method: "POST",
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
    },
  );
  if (!res.ok) throw new Error(`Custom bridge leave failed (${res.status})`);
}

export function normalizeWebhookStatus(raw: unknown): MeetingSessionStatus | null {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return null;
  if (s.includes("waiting_room")) return "in_waiting_room";
  if (s.includes("in_call") || s === "joined" || s === "recording" || s === "in_meeting") {
    return "in_call";
  }
  if (s.includes("joining") || s === "starting" || s === "ready") return "joining";
  if (s.includes("leaving")) return "leaving";
  if (s.includes("done") || s.includes("ended") || s.includes("call_ended") || s === "left") {
    return "ended";
  }
  if (s.includes("fail") || s.includes("fatal") || s.includes("error")) return "failed";
  return null;
}

/** Extracts normalized transcript utterances from Recall.ai, Attendee, or OrgOps custom webhooks. */
export function extractWebhookTranscriptChunks(
  body: Record<string, unknown>,
): Array<{ speaker: string; text: string; timestampMs?: number; isFinal?: boolean; language?: string }> {
  const out: Array<{
    speaker: string;
    text: string;
    timestampMs?: number;
    isFinal?: boolean;
    language?: string;
  }> = [];

  // Direct OrgOps format: { speaker, text } or { transcript: { speaker, text } }
  const direct =
    body.transcript && typeof body.transcript === "object"
      ? (body.transcript as Record<string, unknown>)
      : body;
  if (typeof direct.text === "string" && direct.text.trim()) {
    out.push({
      speaker:
        typeof direct.speaker === "string" && direct.speaker.trim()
          ? direct.speaker.trim()
          : typeof direct.speaker_name === "string" && direct.speaker_name.trim()
            ? direct.speaker_name.trim()
            : "Participant",
      text: direct.text.trim(),
      timestampMs:
        typeof direct.timestampMs === "number"
          ? direct.timestampMs
          : typeof direct.timestamp_ms === "number"
            ? direct.timestamp_ms
            : undefined,
      isFinal: typeof direct.isFinal === "boolean" ? direct.isFinal : true,
      language: typeof direct.language === "string" ? direct.language : undefined,
    });
    return out;
  }

  // Recall.ai / Attendee nested data shape: { data: { data: { participant: { name }, words: [...] } } }
  const data = (body.data && typeof body.data === "object" ? body.data : {}) as Record<string, unknown>;
  const nested = (data.data && typeof data.data === "object" ? data.data : data) as Record<string, unknown>;
  const speaker =
    typeof (nested.participant as any)?.name === "string"
      ? String((nested.participant as any).name).trim()
      : typeof nested.speaker_name === "string"
        ? nested.speaker_name.trim()
        : typeof nested.speaker === "string"
          ? nested.speaker.trim()
          : "Participant";

  if (typeof nested.transcription === "object" && nested.transcription) {
    const tr = nested.transcription as Record<string, unknown>;
    if (typeof tr.transcript === "string" && tr.transcript.trim()) {
      out.push({ speaker, text: tr.transcript.trim(), isFinal: true });
      return out;
    }
  }

  if (Array.isArray(nested.words)) {
    const joined = nested.words
      .map((w: any) => (typeof w?.text === "string" ? w.text : ""))
      .filter(Boolean)
      .join(" ")
      .trim();
    if (joined) {
      out.push({ speaker, text: joined, isFinal: true });
    }
  }

  return out;
}
