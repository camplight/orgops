import { useEffect, useRef, useState, type FormEvent } from "react";
import { apiFetch, apiJson, getApiHeaders } from "../api";
import type { Channel, EventRow } from "../types";
import { formatTimestamp } from "../utils/formatTimestamp";
import { Button, Input, Select, Textarea } from "./ui";

export type StreamNavigation = {
  channels: Channel[];
  refreshChannels: () => Promise<void>;
  open: (id: string) => void;
};

type StreamProps = StreamNavigation & { channel: Channel };
type Action = "fork" | "split" | "merge";
type Context = {
  parent: Channel | null;
  children: Channel[];
  siblings: Channel[];
  origin: EventRow | null;
};
const path = (id: string) => `/api/channels/${encodeURIComponent(id)}`;
const link = "text-sky-300 hover:text-sky-100 hover:underline disabled:text-slate-500";

export function ancestors(channel: Channel, channels: Channel[]) {
  const seen = new Set([channel.id]);
  const trail: Channel[] = [];
  let id = channel.parentChannelId;
  while (id && !seen.has(id)) {
    const parent = channels.find((row) => row.id === id);
    if (!parent) break;
    trail.unshift(parent);
    seen.add(id);
    id = parent.parentChannelId;
  }
  return trail;
}

export function isStreamEvent(event: EventRow) {
  return ["channel.forked", "channel.split", "channel.merged"].includes(event.type);
}

export function StreamOutcome({
  event,
  channels,
  open
}: Pick<StreamNavigation, "channels" | "open"> & { event: EventRow }) {
  if (!isStreamEvent(event)) return null;
  const payload = event.payload as Record<string, unknown> | null;
  const merged = event.type === "channel.merged";
  const id = merged ? payload?.sourceChannelId : payload?.childChannelId;
  const related = channels.find((channel) => channel.id === id);
  return (
    <div
      className={`rounded-lg border-l-2 px-3 py-2 text-xs ${merged ? "border-emerald-400 bg-emerald-950/40" : "border-sky-400 bg-sky-950/40"}`}
    >
      <div className="flex flex-wrap items-center gap-2 text-slate-300">
        {merged ? "Merged from" : event.type === "channel.split" ? "Handed off to" : "Forked to"}
        {related ? (
          <button type="button" className={link} onClick={() => open(related.id)}>
            {related.name} ↗
          </button>
        ) : (
          <span>{typeof payload?.name === "string" ? payload.name : "Unavailable stream"}</span>
        )}
        <span className="text-slate-400">
          {event.source} · {formatTimestamp(event.createdAt)}
        </span>
      </div>
      {merged && typeof payload?.summary === "string" && (
        <p className="mt-1 whitespace-pre-wrap break-words text-sm text-emerald-100">{payload.summary}</p>
      )}
    </div>
  );
}

function FollowControl({ channel, refreshChannels }: StreamProps) {
  const url = `${path(channel.id)}/notification-settings`;
  const [mode, setMode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => {
    let current = true;
    apiJson<{ notifyMode: string }>(url)
      .then(({ notifyMode }) => {
        if (current) setMode(notifyMode);
      })
      .catch(() => {
        if (current) setError(true);
      });
    return () => {
      current = false;
    };
  }, [url]);
  async function change(notifyMode: string) {
    setBusy(true);
    setError(false);
    try {
      await apiFetch(url, {
        method: "PATCH",
        headers: getApiHeaders(),
        body: JSON.stringify({ notifyMode })
      });
      setMode(notifyMode);
      await refreshChannels();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <label className="flex flex-wrap items-center gap-2 text-slate-400">
      Alerts
      <select
        className="rounded border border-slate-700 bg-slate-900 p-1 text-slate-200"
        value={mode}
        disabled={busy || !mode}
        onChange={(e) => void change(e.target.value)}
      >
        {!mode && <option value="">{error ? "Unavailable" : "Loading…"}</option>}
        <option value="ALL">Follow all updates</option>
        <option value="TARGETED">Targeted only</option>
        <option value="MUTED">Muted</option>
      </select>
      {error && (
        <span role="alert" className="text-rose-300">
          Could not sync alerts.
        </span>
      )}
    </label>
  );
}

export function StreamPanel(props: StreamProps) {
  const { channel, channels, open } = props;
  const [context, setContext] = useState<Context | null>(null);
  const [failed, setFailed] = useState(false);
  const [action, setAction] = useState<Action | null>(null);
  useEffect(() => {
    let current = true;
    apiJson<Context>(`${path(channel.id)}/context`)
      .then((result) => {
        if (current) {
          setContext(result);
          setFailed(false);
        }
      })
      .catch(() => {
        if (current) setFailed(true);
      });
    return () => {
      current = false;
    };
  }, [channel.id, channels]);
  const trail = ancestors(channel, channels);
  const children = context?.children ?? channels.filter((row) => row.parentChannelId === channel.id);
  const siblings = channel.parentChannelId
    ? (context?.siblings ??
      channels.filter((row) => row.parentChannelId === channel.parentChannelId && row.id !== channel.id))
    : [];
  const origin = context?.origin;
  const text = (origin?.payload as { text?: unknown })?.text;
  return (
    <nav
      aria-label="Stream hierarchy"
      className="space-y-3 rounded-lg border border-slate-800 bg-slate-900/50 p-3 text-xs text-slate-400 chat-print-hide"
    >
      <div className="flex flex-wrap items-center gap-2 break-all">
        {channel.parentChannelId && !trail.length && <span>Unavailable parent /</span>}
        {trail.map((row) => (
          <button key={row.id} className={link} onClick={() => open(row.id)}>
            {row.name} /
          </button>
        ))}
        <strong className="text-sm text-slate-100">{channel.name}</strong>
        <span className="rounded bg-slate-800 px-2 py-1 capitalize">{channel.forkKind ?? "Root"}</span>
        <div className="ml-auto">
          <FollowControl {...props} />
        </div>
      </div>
      {channel.forkEventId && (
        <div className="break-all border-l border-slate-600 pl-2">
          Origin · {origin?.type} {channel.forkEventId}
          {typeof text === "string" && <p className="line-clamp-2 break-normal text-slate-300">{text}</p>}
        </div>
      )}
      {(
        [
          ["Branches", children],
          ["Siblings", siblings]
        ] as const
      ).map(
        ([title, list]) =>
          list.length > 0 && (
            <div key={title} className="flex max-h-28 flex-wrap items-center gap-2 overflow-auto">
              {title} ({list.length})
              {list.map((row) => (
                <button
                  key={row.id}
                  className="max-w-full truncate rounded border border-slate-700 px-2 py-1 text-sky-200 hover:bg-slate-800"
                  disabled={!channels.some((item) => item.id === row.id)}
                  onClick={() => open(row.id)}
                >
                  {row.name} <span className="text-slate-400">· {row.forkKind ?? "branch"}</span>
                </button>
              ))}
            </div>
          )
      )}
      {failed && <p role="status">Stream context unavailable. Showing known channels.</p>}
      <div className="flex flex-wrap gap-2">
        {channel.canPost !== false && (
          <>
            <Button variant="secondary" onClick={() => setAction("fork")}>
              Fork
            </Button>
            <Button variant="secondary" onClick={() => setAction("split")}>
              Split
            </Button>
          </>
        )}
        {channels.some((row) => row.id !== channel.id && row.canPost !== false) && (
          <Button variant="secondary" onClick={() => setAction("merge")}>
            Merge into…
          </Button>
        )}
      </div>
      {action && <StreamDialog {...props} initial={action} close={() => setAction(null)} />}
    </nav>
  );
}

export function BranchEvent({ event, ...props }: StreamProps & { event: EventRow }) {
  const [show, setShow] = useState(false);
  if (props.channel.canPost === false || props.channel.id !== event.channelId) return null;
  return (
    <>
      <button type="button" className={`${link} chat-print-hide text-xs`} onClick={() => setShow(true)}>
        Fork / split here
      </button>
      {show && <StreamDialog {...props} event={event} initial="fork" close={() => setShow(false)} />}
    </>
  );
}

export async function submitStream(
  channelId: string,
  action: Action,
  name: string,
  detail: string,
  eventId?: string
) {
  const merge = action === "merge";
  const response = await apiFetch(`${path(merge ? name : channelId)}/${merge ? "merge" : "fork"}`, {
    method: "POST",
    headers: getApiHeaders(),
    body: JSON.stringify(
      merge
        ? { sourceChannelId: channelId, summary: detail.trim() }
        : { kind: action, name: name.trim(), description: detail.trim() || undefined, eventId }
    )
  });
  if (merge) return name;
  return ((await response.json()) as Channel).id;
}

function StreamDialog({
  channel,
  channels,
  open,
  refreshChannels,
  initial,
  event,
  close
}: StreamProps & {
  initial: Action;
  event?: EventRow;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const targets = channels.filter((row) => row.id !== channel.id && row.canPost !== false);
  const [action, setAction] = useState(initial);
  const merge = action === "merge";
  const [name, setName] = useState(
    merge ? (targets.find((row) => row.id === channel.parentChannelId)?.id ?? "") : ""
  );
  const [detail, setDetail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const id = saved || (await submitStream(channel.id, action, name, detail, event?.id));
      setSaved(id);
      await refreshChannels();
      if (dialog.current) {
        close();
        open(id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Request failed.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <dialog
      ref={dialog}
      aria-label="Stream action"
      onKeyDown={(e) => e.stopPropagation()}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
      className="m-auto w-[min(28rem,94vw)] rounded-xl border border-slate-700 bg-slate-950 p-5 text-left text-sm text-slate-200 shadow-2xl backdrop:bg-black/60"
    >
      <form onSubmit={submit} className="space-y-4">
        <h3 className="break-words text-base font-semibold">
          {merge ? "Merge from" : "Branch from"} {channel.name}
        </h3>
        {event && (
          <p className="break-all text-xs text-slate-400">
            {event.type} · {event.id}
          </p>
        )}
        <fieldset disabled={busy || !!saved} className="space-y-3">
          {!merge && (
            <div className="flex gap-2">
              {(["fork", "split"] as const).map((kind) => (
                <Button
                  key={kind}
                  type="button"
                  aria-pressed={kind === action}
                  variant={kind === action ? "primary" : "secondary"}
                  className="flex-1 capitalize"
                  onClick={() => setAction(kind)}
                >
                  {kind}
                </Button>
              ))}
            </div>
          )}
          <p className="text-slate-400">
            {merge
              ? "Publish only your summary to the destination’s audience. No events are replayed."
              : action === "split"
                ? "Hand work off to a new stream. The original history stays in place."
                : "Explore a parallel path while keeping the original stream active."}
          </p>
          {merge ? (
            <label className="block">
              Destination
              <Select value={name} onChange={(e) => setName(e.target.value)} required>
                <option value="">Choose a stream</option>
                {targets.map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.name} · {row.visibility}
                    {row.id === channel.parentChannelId ? " · Parent" : ""}
                  </option>
                ))}
              </Select>
            </label>
          ) : (
            <label className="block">
              Stream name
              <Input value={name} onChange={(e) => setName(e.target.value)} required />
            </label>
          )}
          <label className="block">
            {merge ? "Outcome summary" : "Description (optional)"}
            <Textarea
              rows={4}
              required={merge}
              value={detail}
              onChange={(e) => setDetail(e.target.value)}
            />
          </label>
        </fieldset>
        {error && (
          <p role="alert" className="break-words text-rose-300">
            {saved ? "Saved, but refresh failed. " : ""}
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" disabled={busy} onClick={close}>
            {saved ? "Close" : "Cancel"}
          </Button>
          <Button disabled={busy || !name.trim() || (merge && !detail.trim())}>
            {busy ? "Saving…" : saved ? "Retry refresh" : merge ? "Merge summary" : `Create ${action}`}
          </Button>
        </div>
      </form>
    </dialog>
  );
}
