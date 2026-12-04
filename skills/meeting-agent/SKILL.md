---
name: meeting-agent
description: Join live Google Meet and Microsoft Teams calls, stream live transcripts into an OrgOps channel, send in-meeting chat messages, speak into the call, and capture structured meeting summaries.
---

# Meeting Agent Skill (Google Meet & Microsoft Teams)

Use this skill whenever a human or agent asks you to join, monitor, participate in, or leave a **Google Meet** (`https://meet.google.com/...`) or **Microsoft Teams** (`https://teams.microsoft.com/l/meetup-join/...` or `https://teams.live.com/meet/...`) call.

## Supported Providers

The OrgOps API meeting bridge (`/api/meetings/*`) reads provider settings from either environment variables **or OrgOps encrypted public secrets** (no API restart required):

- **Attendee (Recommended — open-source, self-hosted, free):** Set `ATTENDEE_API_URL` (e.g. `http://127.0.0.1:8000`) and `ATTENDEE_API_KEY`.
- **Recall.ai (managed SaaS):** Set `RECALL_API_KEY` (and optional `RECALL_REGION`, default `us-west-2`).
- **Custom Webhook Bridge:** Set `MEETING_BRIDGE_URL` and optional `MEETING_BRIDGE_TOKEN`.
- **Stub mode (testing/local dev):** Set `ORGOPS_MEETING_STUB=1`.

## Self-Hosting Attendee (Automated Agent Setup Helper)

Use the bundled `setup-attendee.ts` helper to check, install, start, and wire up open-source [Attendee](https://github.com/attendee-labs/attendee) automatically with zero manual UI clicks:

```bash
# 1. Check Docker, local Attendee status, and active OrgOps meeting provider (fast — safe in shell_run)
node --import tsx skills/meeting-agent/assets/setup-attendee.ts status
```

If `orgopsActiveMeetingProvider` is not `"attendee"` and Docker is running, run the full automated installer using **`shell_start`** (NOT `shell_run`, because the first Docker image build takes ~3–5 minutes and exceeds `shell_run`'s 45s timeout), then monitor with **`shell_tail`**:

```bash
# 2. Clone attendee-labs/attendee, build & start Docker Compose, migrate DB,
#    mint an Attendee API key, and store ATTENDEE_API_URL / ATTENDEE_API_KEY /
#    ORGOPS_MEETING_PROVIDER=attendee into OrgOps public secrets automatically:
node --import tsx skills/meeting-agent/assets/setup-attendee.ts install
```

Useful maintenance commands (fast — safe in `shell_run`):

```bash
# Re-mint an Attendee API key from an already-running stack and update OrgOps secrets
node --import tsx skills/meeting-agent/assets/setup-attendee.ts provision-key

# Start without rebuilding the Docker image (after initial install)
node --import tsx skills/meeting-agent/assets/setup-attendee.ts install --skip-build

# Stop the local Attendee Docker Compose stack
node --import tsx skills/meeting-agent/assets/setup-attendee.ts stop
```

> **Note on webhooks when running Attendee in Docker:** Attendee runs inside Docker containers; for Attendee to push live `transcript.update` and `bot.state_change` webhooks back to a local OrgOps API, ensure `ORGOPS_PUBLIC_URL` (or the API's reachable host URL, e.g. `http://host.docker.internal:8787`) is reachable from inside Docker.

## Meeting Commands

Run the bundled CLI helper with `shell_run`:

```bash
# Join a Google Meet or Microsoft Teams call and bridge transcripts to the current OrgOps channel
node --import tsx skills/meeting-agent/assets/meeting.ts join \
  --url "https://meet.google.com/abc-defg-hij" \
  --channel "$ORGOPS_CHANNEL_ID" \
  --name "OrgOps Meeting Agent"

# List active meeting sessions in the channel
node --import tsx skills/meeting-agent/assets/meeting.ts list --channel "$ORGOPS_CHANNEL_ID"

# Send a message to the meeting's in-call chat
node --import tsx skills/meeting-agent/assets/meeting.ts chat \
  --meeting "<meetingId>" \
  --text "Hello everyone! I'm taking notes for the team."

# Speak into the live call (TTS / audio output when supported by provider)
node --import tsx skills/meeting-agent/assets/meeting.ts speak \
  --meeting "<meetingId>" \
  --text "Quick update: the deployment check passed."

# Leave the call
node --import tsx skills/meeting-agent/assets/meeting.ts leave \
  --meeting "<meetingId>" \
  --reason "Call finished"
```

## Live Transcript Handling

While in a meeting, the OrgOps meeting bridge emits `meeting.transcript.chunk` and `meeting.status.updated` events into the bound OrgOps channel:

- Listen to `meeting.transcript.chunk` events (`{ meetingId, platform, speaker, text }`).
- Only interrupt or speak in the call when explicitly addressed or asked to report status.
- When `meeting.status.updated` reports `status: "ended"`, post a concise structured summary (Attendees, Key Decisions, Action Items with owners) to the OrgOps channel.
