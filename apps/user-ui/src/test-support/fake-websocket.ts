import type { EventRow } from "../types";

type ClientFrame = {
  readonly type: string;
  readonly topic?: string;
};

type Listener = ((event: Event) => void) | null;
type MessageListener = ((event: MessageEvent) => void) | null;

const openSockets: Array<FakeWebSocket> = [];
const allSockets: Array<FakeWebSocket> = [];

const parseClientFrame = (data: string): ClientFrame => {
  const parsed: unknown = JSON.parse(data);
  if (typeof parsed !== "object" || parsed === null || !("type" in parsed)) {
    return { type: "unknown" };
  }
  const topic = "topic" in parsed && typeof parsed.topic === "string" ? parsed.topic : undefined;
  return { type: String(parsed.type), topic };
};

export class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly url: string;
  readyState = FakeWebSocket.CONNECTING;
  onopen: Listener = null;
  onclose: Listener = null;
  onerror: Listener = null;
  onmessage: MessageListener = null;
  private readonly frames: Array<ClientFrame> = [];

  constructor(url: string) {
    this.url = url;
    allSockets.push(this);
    setTimeout(() => this.acceptConnection(), 0);
  }

  send(data: string): void {
    this.frames.push(parseClientFrame(data));
  }

  close(): void {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    const openIndex = openSockets.indexOf(this);
    if (openIndex >= 0) openSockets.splice(openIndex, 1);
    this.onclose?.(new Event("close"));
  }

  sentFrames(): ReadonlyArray<ClientFrame> {
    return [...this.frames];
  }

  subscribedTopics(): ReadonlySet<string> {
    return this.frames.reduce((topics, frame) => {
      if (!frame.topic) return topics;
      if (frame.type === "subscribe") return new Set([...topics, frame.topic]);
      if (frame.type === "unsubscribe") return new Set([...topics].filter((topic) => topic !== frame.topic));
      return topics;
    }, new Set<string>());
  }

  receive(message: unknown): void {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(message) }));
  }

  dropConnection(): void {
    this.close();
  }

  private acceptConnection(): void {
    if (this.readyState !== FakeWebSocket.CONNECTING) return;
    this.readyState = FakeWebSocket.OPEN;
    openSockets.push(this);
    this.onopen?.(new Event("open"));
  }
}

export const fakeWebSockets = {
  all: (): ReadonlyArray<FakeWebSocket> => [...allSockets],
  open: (): ReadonlyArray<FakeWebSocket> => [...openSockets],
  latest: (): FakeWebSocket | undefined => allSockets.at(-1),
  reset: (): void => {
    openSockets.splice(0, openSockets.length);
    allSockets.splice(0, allSockets.length);
  },
};

export const broadcastEvent = (event: EventRow): void => {
  const topic = `channel:${event.channelId ?? ""}`;
  fakeWebSockets
    .open()
    .filter((socket) => socket.subscribedTopics().has(topic))
    .forEach((socket) => socket.receive({ type: "event", topic, data: event }));
};
