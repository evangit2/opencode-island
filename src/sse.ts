import { log } from "./debug";
import type { ChannelConfig, OpenCodeEvent, Part } from "./opencode";

function basicAuth(password: string): string {
  return `Basic ${btoa(`opencode:${password}`)}`;
}

function serverKey(serverUrl: string, password: string | null): string {
  return `${serverUrl}|${password ?? ""}`;
}

type SseEventCallback = (event: OpenCodeEvent) => void;

interface DirectoryListener {
  directory: string;
  callback: SseEventCallback;
}

interface ConnectionState {
  serverUrl: string;
  password: string | null;
  listeners: Set<DirectoryListener>;
  ac: AbortController;
  backoff: number;
  running: boolean;
  textBuf: Map<string, string>;
  sessionDir: Map<string, string>;
  toolNames: Map<string, Map<string, string>>;
}

const connections = new Map<string, ConnectionState>();

function getOrCreateConnection(cfg: ChannelConfig): ConnectionState {
  const key = serverKey(cfg.serverUrl, cfg.password);
  let conn = connections.get(key);
  if (!conn) {
    conn = {
      serverUrl: cfg.serverUrl,
      password: cfg.password,
      listeners: new Set(),
      ac: new AbortController(),
      backoff: 500,
      running: false,
      textBuf: new Map(),
      sessionDir: new Map(),
      toolNames: new Map(),
    };
    connections.set(key, conn);
  }
  return conn;
}

/** Warm the session->directory cache (called by createSession). */
export function rememberSession(cfg: ChannelConfig, sessionID: string): void {
  getOrCreateConnection(cfg).sessionDir.set(sessionID, cfg.directory);
}

async function lookupSessionDir(conn: ConnectionState, sessionID: string): Promise<string | undefined> {
  const known = conn.sessionDir.get(sessionID);
  if (known) return known;
  try {
    const headers: Record<string, string> = {};
    if (conn.password) headers["Authorization"] = basicAuth(conn.password);
    const res = await fetch(`${conn.serverUrl}/api/session/${encodeURIComponent(sessionID)}`, {
      headers,
      signal: conn.ac.signal,
    });
    if (!res.ok) return undefined;
    const json = (await res.json().catch(() => undefined)) as
      | { data?: { location?: { directory?: string } } }
      | undefined;
    const dir = json?.data?.location?.directory;
    if (dir) conn.sessionDir.set(sessionID, dir);
    return dir;
  } catch {
    return conn.sessionDir.get(sessionID);
  }
}

async function runSseLoop(conn: ConnectionState): Promise<void> {
  conn.running = true;
  while (!conn.ac.signal.aborted) {
    try {
      await streamEvents(conn);
      conn.backoff = 500;
    } catch (err) {
      if (conn.ac.signal.aborted) break;
      log.error("SSE error for", conn.serverUrl, err);
    }
    if (conn.ac.signal.aborted) break;
    log.warn("SSE reconnecting in", conn.backoff, "ms", conn.serverUrl);
    await Bun.sleep(conn.backoff);
    conn.backoff = Math.min(conn.backoff * 2, 30_000);
  }
  conn.running = false;
}

async function streamEvents(conn: ConnectionState): Promise<void> {
  const url = `${conn.serverUrl}/api/event`;
  const headers: Record<string, string> = {};
  if (conn.password) {
    headers["Authorization"] = basicAuth(conn.password);
  }

  log.debug("SSE connecting", conn.serverUrl);
  const res = await fetch(url, { headers, signal: conn.ac.signal });
  if (!res.ok || !res.body) throw new Error(`SSE connection failed: ${res.status}`);
  log.debug("SSE connected", conn.serverUrl);

  const reader = res.body.getReader();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += new TextDecoder().decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        if (!line.startsWith("data: ")) continue;
        try {
          const raw = JSON.parse(line.slice(6)) as Record<string, unknown>;
          await dispatch(conn, raw);
        } catch {
          // skip malformed JSON
        }
      }
    }
  } finally {
    reader.releaseLock();
    log.debug("SSE stream ended", conn.serverUrl);
  }
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function turnEnd(conn: ConnectionState, sid: string): OpenCodeEvent[] {
  for (const k of [...conn.textBuf.keys()]) {
    if (k.startsWith(`${sid}|`)) {
      conn.textBuf.delete(k);
      conn.toolNames.delete(k);
    }
  }
  return [{ type: "message.updated", sessionID: sid, properties: { info: { id: sid, finish: "stop" } } }];
}

function authedHeaders(conn: ConnectionState): Record<string, string> {
  return conn.password ? { Authorization: basicAuth(conn.password) } : {};
}

/** v2 tool events carry no tool name (and completion events carry no input) —
 *  resolve callID -> {name, input} via the message content parts, cached per
 *  assistant message. */
async function toolPart(
  conn: ConnectionState,
  sid: string,
  mid: string,
  callID: string,
): Promise<{ name?: string; input?: Record<string, unknown> }> {
  const key = `${sid}|${mid}`;
  let m = conn.toolNames.get(key);
  if (!m) {
    m = new Map();
    conn.toolNames.set(key, m);
    try {
      const res = await fetch(
        `${conn.serverUrl}/api/session/${encodeURIComponent(sid)}/message/${encodeURIComponent(mid)}`,
        { headers: authedHeaders(conn), signal: conn.ac.signal },
      );
      if (res.ok) {
        const json = (await res.json().catch(() => ({}))) as {
          data?: { content?: Array<{ type?: string; id?: string; name?: string; state?: { input?: Record<string, unknown> } }> };
        };
        for (const c of json.data?.content ?? []) {
          if (c?.type === "tool" && c.id && c.name) {
            m.set(c.id, JSON.stringify({ name: c.name, input: c.state?.input ?? {} }));
          }
        }
      }
    } catch {
      // fall through to undefined; renderer shows a generic line
    }
    // No names yet (parts not written) — drop the empty cache so the
    // completion/failure event retries the lookup instead of reusing it.
    if (m.size === 0) conn.toolNames.delete(key);
  }
  try {
    const parsed = JSON.parse(m.get(callID) ?? "") as { name?: string; input?: Record<string, unknown> };
    return { name: parsed.name, input: parsed.input };
  } catch {
    return {};
  }
}

async function translate(conn: ConnectionState, raw: Record<string, unknown>): Promise<OpenCodeEvent[]> {
  const type = str(raw.type) ?? str(raw.event) ?? "unknown";
  const data = (raw.data ?? {}) as Record<string, unknown>;
  const sid = str(data.sessionID);

  switch (type) {
    case "session.text.delta": {
      if (!sid) return [];
      const mid = str(data.assistantMessageID) ?? "";
      const delta = str(data.delta) ?? "";
      const key = `${sid}|${mid}`;
      conn.textBuf.set(key, (conn.textBuf.get(key) ?? "") + delta);
      // typing pulse (no part -> ThreadCore.showTyping, rate-limited downstream)
      return [{ type: "message.part.updated", sessionID: sid }];
    }
    case "session.text.ended": {
      if (!sid) return [];
      const mid = str(data.assistantMessageID) ?? "";
      const key = `${sid}|${mid}`;
      const text = conn.textBuf.get(key) ?? str(data.text) ?? "";
      conn.textBuf.delete(key);
      if (!text.trim()) return [];
      const part: Part = {
        type: "text",
        text,
        time: { end: new Date().toISOString() },
        messageID: mid || undefined,
        sessionID: sid,
      };
      return [{ type: "message.part.updated", sessionID: sid, part }];
    }
    case "session.tool.called":
    case "session.tool.success":
    case "session.tool.failed": {
      if (!sid) return [];
      const status = type === "session.tool.called" ? "running" : type === "session.tool.success" ? "completed" : "error";
      const mid = str(data.assistantMessageID) ?? str(data.messageID) ?? "";
      const callID = str(data.id) ?? str(data.callID) ?? str(data.toolCallID) ?? "";
      const eventInput = (data.input ?? data.args ?? {}) as Record<string, unknown>;
      const cached = callID ? await toolPart(conn, sid, mid, callID) : {};
      const input = Object.keys(eventInput).length > 0 ? eventInput : (cached.input ?? {});
      const part: Part = {
        id: callID || undefined,
        type: "tool",
        tool: cached.name ?? "tool",
        state: {
          status,
          title: str(data.title),
          input,
        },
        messageID: mid || undefined,
        sessionID: sid,
      };
      return [{ type: "message.part.updated", sessionID: sid, part }];
    }
    case "session.renamed": {
      if (!sid) return [];
      const title = str(data.title);
      return [{ type: "session.updated", sessionID: sid, properties: { info: { title: title ?? null } } }];
    }
    case "session.moved": {
      if (!sid) return [];
      const loc = data.location as { directory?: unknown } | undefined;
      if (typeof loc?.directory === "string") conn.sessionDir.set(sid, loc.directory);
      return [];
    }
    case "permission.asked": {
      if (!sid) return [];
      return [{ type: "permission.asked", sessionID: sid, properties: { ...(data as OpenCodeEvent["properties"]) } }];
    }
    case "form.created": {
      const form = (data.form ?? {}) as Record<string, unknown>;
      const fsid = str(form.sessionID) ?? sid;
      if (!fsid) return [];
      return [{ type: "question.asked", sessionID: fsid, properties: { ...(data as OpenCodeEvent["properties"]) } }];
    }
    case "session.execution.failed": {
      if (!sid) return [];
      const err = data.error as Record<string, unknown> | undefined;
      const message = str(err?.message) ?? str(data.message) ?? "unknown";
      return [{ type: "session.error", sessionID: sid, properties: { error: { message } } }];
    }
    case "session.idle":
    case "session.execution.succeeded":
    case "session.execution.interrupted": {
      if (!sid) return [];
      return turnEnd(conn, sid);
    }
    default:
      return [];
  }
}

function eventSessionID(raw: Record<string, unknown>): string | undefined {
  const data = (raw.data ?? {}) as Record<string, unknown>;
  const direct = str(data.sessionID);
  if (direct) return direct;
  const form = data.form as Record<string, unknown> | undefined;
  return str(form?.sessionID);
}

async function dispatch(conn: ConnectionState, raw: Record<string, unknown>): Promise<void> {
  let events: OpenCodeEvent[];
  try {
    events = await translate(conn, raw);
  } catch (err) {
    log.error("SSE translate error", err);
    return;
  }
  if (events.length === 0) return;

  const sid = eventSessionID(raw);
  let directory: string | undefined;
  if (sid) {
    directory = await lookupSessionDir(conn, sid);
  }

  for (const listener of conn.listeners) {
    if (directory !== undefined && listener.directory !== directory) continue;
    for (const event of events) {
      try {
        listener.callback(event);
      } catch (err) {
        log.error("SSE listener error", listener.directory, event.type, err);
      }
    }
  }
}

export function subscribe(cfg: ChannelConfig, signal: AbortSignal): AsyncGenerator<OpenCodeEvent> {
  const conn = getOrCreateConnection(cfg);
  const queue: OpenCodeEvent[] = [];
  let waker: (() => void) | null = null;

  const listener: DirectoryListener = {
    directory: cfg.directory,
    callback: (event) => {
      queue.push(event);
      waker?.();
      waker = null;
    },
  };

  conn.listeners.add(listener);

  const onAbort = () => {
    conn.listeners.delete(listener);
    if (conn.listeners.size === 0) {
      conn.ac.abort();
      connections.delete(serverKey(cfg.serverUrl, cfg.password));
    }
    waker?.();
    waker = null;
  };

  if (signal.aborted) {
    onAbort();
  } else {
    signal.addEventListener("abort", onAbort, { once: true });
  }

  if (!conn.running) {
    runSseLoop(conn);
  }

  return {
    async next() {
      while (true) {
        if (signal.aborted) return { done: true as const, value: undefined };
        if (queue.length > 0) {
          return { done: false as const, value: queue.shift()! };
        }
        await new Promise<void>((r) => {
          waker = r;
        });
      }
    },
    async return(value: undefined) {
      onAbort();
      return { done: true as const, value };
    },
    async throw(e: unknown) {
      onAbort();
      throw e;
    },
    [Symbol.asyncIterator]() {
      return this;
    },
    [Symbol.asyncDispose]() {
      onAbort();
      return Promise.resolve();
    },
  };
}
