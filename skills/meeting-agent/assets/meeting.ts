const apiUrl = (process.env.ORGOPS_API_URL || "http://127.0.0.1:8787").replace(/\/+$/, "");
const runnerToken = (process.env.ORGOPS_RUNNER_TOKEN || "").trim();

function parseArgs(argv: string[]) {
  const [command, ...rest] = argv;
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const val = rest[i + 1];
      if (val !== undefined && !val.startsWith("--")) {
        flags[key] = val;
        i += 1;
      } else {
        flags[key] = "true";
      }
    }
  }
  return { command, flags };
}

async function callApi(path: string, init: RequestInit = {}) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(runnerToken ? { "x-orgops-runner-token": runnerToken } : {}),
    ...((init.headers as Record<string, string>) ?? {}),
  };
  const res = await fetch(`${apiUrl}${path}`, { ...init, headers });
  const text = await res.text();
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {
    // keep raw text
  }
  if (!res.ok) {
    console.error(JSON.stringify({ ok: false, status: res.status, error: data }, null, 2));
    process.exit(1);
  }
  console.log(JSON.stringify(data, null, 2));
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  const channelId = flags.channel || process.env.ORGOPS_CHANNEL_ID || process.env.ORGOPS_WRAPPED_CHANNEL_ID || "";

  if (command === "join") {
    if (!flags.url || !channelId) {
      console.error("Usage: meeting.ts join --url <google-meet-or-teams-url> --channel <channelId> [--name <botName>] [--provider recall|attendee|custom-webhook|stub]");
      process.exit(2);
    }
    await callApi("/api/meetings/join", {
      method: "POST",
      body: JSON.stringify({
        channelId,
        meetingUrl: flags.url,
        ...(flags.name ? { botName: flags.name } : {}),
        ...(flags.provider ? { provider: flags.provider } : {}),
      }),
    });
    return;
  }

  if (command === "list") {
    const query = channelId ? `?channelId=${encodeURIComponent(channelId)}` : "";
    await callApi(`/api/meetings${query}`);
    return;
  }

  if (command === "chat") {
    if (!flags.meeting || !flags.text) {
      console.error("Usage: meeting.ts chat --meeting <meetingId> --text <message>");
      process.exit(2);
    }
    await callApi(`/api/meetings/${encodeURIComponent(flags.meeting)}/chat`, {
      method: "POST",
      body: JSON.stringify({ text: flags.text }),
    });
    return;
  }

  if (command === "speak") {
    if (!flags.meeting || !flags.text) {
      console.error("Usage: meeting.ts speak --meeting <meetingId> --text <utterance> [--voice <voice>]");
      process.exit(2);
    }
    await callApi(`/api/meetings/${encodeURIComponent(flags.meeting)}/speak`, {
      method: "POST",
      body: JSON.stringify({
        text: flags.text,
        ...(flags.voice ? { voice: flags.voice } : {}),
      }),
    });
    return;
  }

  if (command === "leave") {
    if (!flags.meeting) {
      console.error("Usage: meeting.ts leave --meeting <meetingId> [--reason <reason>]");
      process.exit(2);
    }
    await callApi(`/api/meetings/${encodeURIComponent(flags.meeting)}/leave`, {
      method: "POST",
      body: JSON.stringify({ ...(flags.reason ? { reason: flags.reason } : {}) }),
    });
    return;
  }

  console.error("Unknown command. Expected: join | list | chat | speak | leave");
  process.exit(2);
}

void main();
