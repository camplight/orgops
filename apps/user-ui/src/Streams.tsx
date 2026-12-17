import { useEffect, useRef, useState, type FormEvent } from "react";
import { apiJson } from "./api";
import { canMergeStream, canWriteStream, createStream, mergeStream, streamRelations, type StreamAction } from "./streamActions";
import type { Channel, EventRow } from "./types";

type StreamProps = {
  channel: Channel;
  channels: Channel[];
  label: (channel: Channel) => string;
};

export function StreamNav({ channel, channels, label, onOpen, onAction }: StreamProps & {
  onOpen: (channel: Channel, eventId?: string, origin?: EventRow | null) => void;
  onAction: (action: StreamAction) => void;
}) {
  const { parent, children, siblings } = streamRelations(channel, channels);
  const related = [...children, ...siblings];
  const [origin, setOrigin] = useState<EventRow | null>(null);
  const writable = canWriteStream(channel);
  const hasDestination = channels.some((entry) => canMergeStream(channel, entry));
  const destination = parent && canMergeStream(channel, parent) ? parent : undefined;
  useEffect(() => {
    if (!parent || !channel.forkEventId) return;
    const controller = new AbortController();
    void apiJson<{ origin: EventRow | null }>(`/api/channels/${encodeURIComponent(channel.id)}/context`, {
      signal: controller.signal
    }).then(({ origin }) => {
      if (origin?.id === channel.forkEventId) setOrigin(origin);
    }).catch(() => { /* The parent link still works without an origin preview. */ });
    return () => controller.abort();
  }, [channel.id, channel.forkEventId, parent?.id]);

  if (!writable && !parent && !children.length) return null;
  return (
    <nav className="stream-nav" aria-label="Streams">
      {parent && <>
        <button type="button" title={`Open parent: ${label(parent)}`} onClick={() => onOpen(parent)}>
          ↑ {channel.forkKind === "split" ? "Handoff" : channel.forkKind === "thread" ? "Thread" : "Fork"} from {label(parent)}
        </button>
        {channel.forkEventId && (
          <button type="button" onClick={() => onOpen(parent, channel.forkEventId ?? undefined, origin)}>
            View origin{origin?.createdAt ? ` · ${new Date(origin.createdAt).toLocaleDateString()}` : ""}
          </button>
        )}
      </>}
      {writable && <>
        <button type="button" onClick={() => onAction({ kind: "fork" })}>+ Fork / split</button>
        {hasDestination && (
          <button type="button" onClick={() => onAction({ kind: "merge", source: channel, target: destination })}>
            Merge results
          </button>
        )}
      </>}
      {related.length === 1 ? (
        <button type="button" title={label(related[0])} onClick={() => onOpen(related[0])}>
          {children.length ? "↳ Child" : "↔ Sibling"} · {label(related[0])}
        </button>
      ) : related.length > 1 && (
        <select aria-label="Related streams" value="" onChange={(event) => {
          const selected = related.find((entry) => entry.id === event.target.value);
          if (selected) onOpen(selected);
        }}>
          <option value="" disabled>Streams ({related.length})</option>
          {Object.entries({ Children: children, Siblings: siblings }).map(([group, entries]) => (
            entries.length > 0 && (
              <optgroup key={group} label={group}>
                {entries.map((entry) => <option key={entry.id} value={entry.id}>
                  {label(entry)} · {entry.forkKind}{entry.archivedAt ? " · Archived" : ""}
                </option>)}
              </optgroup>
            )
          ))}
        </select>
      )}
    </nav>
  );
}

export function StreamDialog({
  channel, channels, label, action, onClose, onCreated, onMerged
}: StreamProps & {
  action: StreamAction;
  onClose: () => void;
  onCreated: (child: Channel) => void;
  onMerged: (id: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [kind, setKind] = useState(action.kind);
  const [name, setName] = useState("");
  const [details, setDetails] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [targetId, setTargetId] = useState(action.kind === "merge" ? action.target?.id ?? "" : "");
  const source = action.kind === "merge" ? channels.find((entry) => entry.id === action.source.id) : undefined;
  const targets = source ? channels.filter((entry) => canMergeStream(source, entry)) : [];
  const target = targets.find((entry) => entry.id === targetId);
  const enabled = canWriteStream(channel) && (kind === "merge"
    ? Boolean(source && target && details.trim())
    : Boolean(name.trim()));

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    element.querySelector<HTMLElement>("[data-focus]")?.focus();
    return () => element.close();
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !enabled) return;
    setBusy(true);
    setError("");
    try {
      if (action.kind === "merge") {
        if (!source || !target) return;
        await mergeStream(source, target, details);
        onMerged(target.id);
      } else if (kind !== "merge") {
        const child = await createStream(channel.id, kind, name, details, action.eventId);
        onCreated(child);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not save this stream.";
      try {
        const parsed = JSON.parse(message);
        setError(typeof parsed.error === "string" ? parsed.error : message);
      } catch {
        setError(message);
      }
      setBusy(false);
    }
  }

  return (
    <dialog ref={dialog} className="stream-dialog" aria-labelledby="stream-title"
      onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}>
      <form onSubmit={submit}>
        <h2 id="stream-title">{kind === "merge" ? "Merge results" : "New stream"}</h2>
        {action.kind === "merge" ? (
          <>
            <p>Post a summary from <strong>{source ? label(source) : "Unavailable stream"}</strong>. Messages stay in their original stream.</p>
            <label>Merge into
              <select required value={target?.id ?? ""} disabled={busy} onChange={(event) => setTargetId(event.target.value)}>
                <option value="" disabled>Choose a destination</option>
                {targets.map((entry) => <option key={entry.id} value={entry.id}>
                  {label(entry)} · {entry.visibility === "PUBLIC" ? "Public" : "Private"}
                </option>)}
              </select>
            </label>
            <p>Everyone who can view the destination will see your summary.</p>
          </>
        ) : (
          <>
            <p>From <strong>{label(channel)}</strong>{action.context && ` · ${action.context}`}</p>
            <div className="stream-modes">
              <button type="button" disabled={busy} aria-pressed={kind === "fork"} onClick={() => setKind("fork")}>Fork</button>
              <button type="button" disabled={busy} aria-pressed={kind === "split"} onClick={() => setKind("split")}>Split</button>
            </div>
            <p>{kind === "fork"
              ? "Explore a parallel direction in a linked stream."
              : "Hand off the conversation to a new stream. Earlier messages stay here."}</p>
            <label>Stream name
              <input required maxLength={512} data-focus disabled={busy} value={name} onChange={(event) => setName(event.target.value)} />
            </label>
          </>
        )}
        <label>{kind === "merge" ? "Result summary" : "Description (optional)"}
          <textarea data-focus={kind === "merge" ? "" : undefined} required={kind === "merge"}
            maxLength={kind === "merge" ? 16384 : 8192} rows={kind === "merge" ? 5 : 3} disabled={busy} value={details} onChange={(event) => setDetails(event.target.value)} />
        </label>
        {error && <p role="alert">{error}</p>}
        <footer>
          <button type="button" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="submit" disabled={busy || !enabled}>
            {busy ? "Saving…" : kind === "merge" ? "Merge results" : kind === "split" ? "Split stream" : "Fork stream"}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
