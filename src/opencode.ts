function basicAuth(password: string): string {
  return `Basic ${btoa(`opencode:${password}`)}`;
}

export interface FileContent {
  type: "text" | "binary";
  content: string;
  encoding?: "base64";
  mimeType?: string;
}

/**
 * Optional SSH file relay for isolated setups: when the OpenCode server
 * runs on a separate machine/VM, attachments are staged there over SSH
 * so the agent can read them with its own tools. Leave BRIDGE_SSH_HOST
 * empty to disable (attachments are then referenced by URL only).
 */
export const VM_HOST = process.env.BRIDGE_SSH_HOST ?? "";
export const VM_USER = process.env.BRIDGE_SSH_USER ?? "opencode";
export const VM_SSH_KEY = process.env.BRIDGE_SSH_KEY ?? "";
const VM_KNOWN_HOSTS = process.env.BRIDGE_SSH_KNOWN_HOSTS ?? "";
const UPLOAD_ROOT = process.env.BRIDGE_UPLOAD_ROOT ?? ".bridge-uploads";

export const sshConfigured = VM_HOST !== "" && VM_SSH_KEY !== "";

function sshArgs(): string[] {
  const args = ["-i", VM_SSH_KEY, "-o", "BatchMode=yes"];
  if (VM_KNOWN_HOSTS) args.push("-o", `UserKnownHostsFile=${VM_KNOWN_HOSTS}`);
  args.push(
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    "ConnectTimeout=15",
    `${VM_USER}@${VM_HOST}`,
  );
  return args;
}

async function runSsh(args: string[], stdin?: Uint8Array): Promise<{ code: number; out: Uint8Array; err: string }> {
  const proc = Bun.spawn(["ssh", ...sshArgs(), ...args], {
    stdin: stdin ? new Response(stdin) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).arrayBuffer().then((b) => new Uint8Array(b)),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  return { code, out, err };
}

async function runScp(local: string, remote: string): Promise<void> {
  const proc = Bun.spawn([
    "scp", "-i", VM_SSH_KEY,
    "-o", "BatchMode=yes",
    "-o", `UserKnownHostsFile=${VM_KNOWN_HOSTS}`,
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", "ConnectTimeout=15",
    local, `${VM_USER}@${VM_HOST}:${remote}`,
  ], { stdout: "pipe", stderr: "pipe" });
  const err = await new Response(proc.stderr).text();
  const code = await proc.exited;
  if (code !== 0) throw new Error(`scp failed: ${err.slice(0, 200)}`);
}

/** Fetch a file FROM the agent host (outbound Discord attachments). */
export async function getFileContent(
  cfg: ChannelConfig,
  path: string,
): Promise<{ name: string; content: Buffer }> {
  if (!sshConfigured) throw new Error("file relay not configured (set BRIDGE_SSH_HOST/BRIDGE_SSH_KEY)");
  if (!path.startsWith("/") || path.includes("..")) throw new Error(`refusing unsafe path: ${path}`);
  const { code, out, err } = await runSsh(["cat", "--", path]);
  if (code !== 0) throw new Error(`remote cat failed: ${err.slice(0, 200) || `exit ${code}`}`);
  const buf = Buffer.from(out);
  if (buf.length > 10 * 1024 * 1024) throw new Error("file too big for Discord (>10MB)");
  const name = path.split("/").pop() || path;
  return { name, content: buf };
}

/** Push a host-local file TO the agent host dropbox (inbound Discord attachments). */
export async function sendFileToVM(localPath: string, threadId: string, name: string): Promise<string> {
  if (!sshConfigured) throw new Error("file relay not configured (set BRIDGE_SSH_HOST/BRIDGE_SSH_KEY)");
  const safeName = name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "file";
  const remoteDir = `${UPLOAD_ROOT}/${threadId}`;
  const mk = await runSsh(["mkdir", "-p", "--", remoteDir]);
  if (mk.code !== 0) throw new Error(`remote mkdir failed: ${mk.err.slice(0, 200)}`);
  const remote = `${remoteDir}/${safeName}`;
  await runScp(localPath, remote);
  return `/home/${VM_USER}/${remote}`;
}

export interface ChannelConfig {
  channelId: string;
  serverUrl: string;
  password: string | null;
  directory: string;
}

function headers(cfg: ChannelConfig): Record<string, string> {
  return {
    "Content-Type": "application/json",
    ...(cfg.password ? { Authorization: basicAuth(cfg.password) } : {}),
  };
}

async function postRaw(cfg: ChannelConfig, path: string, body: unknown): Promise<Response> {
  const url = new URL(path, cfg.serverUrl).href;
  return fetch(url, {
    method: "POST",
    headers: headers(cfg),
    body: JSON.stringify(body),
  });
}

function unwrap<T>(json: unknown): T {
  if (json !== null && typeof json === "object" && "data" in (json as Record<string, unknown>)) {
    return (json as { data: T }).data;
  }
  return json as T;
}

async function post<T>(cfg: ChannelConfig, path: string, body: unknown): Promise<T> {
  const res = await postRaw(cfg, path, body);
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let message = text || res.statusText;
    try {
      const j = JSON.parse(text) as { properties?: { message?: string }; message?: string; error?: { message?: string } };
      message = j.properties?.message ?? j.error?.message ?? j.message ?? message;
    } catch {
      // keep text
    }
    throw new Error(`${path} failed (${res.status}): ${message.slice(0, 300)}`);
  }
  const json = (await res.json().catch(() => undefined)) as unknown;
  return unwrap<T>(json);
}

export async function createSession(cfg: ChannelConfig, title?: string): Promise<string> {
  const body: Record<string, unknown> = { location: { directory: cfg.directory } };
  if (title) body.title = title;
  try {
    const info = await post<{ id: string }>(cfg, "/api/session", body);
    if (!info?.id) throw new Error("no session id in response");
    rememberSession(cfg, info.id);
    return info.id;
  } catch (err) {
    if (title && String((err as Error).message).includes("(400)")) {
      const info = await post<{ id: string }>(cfg, "/api/session", {
        location: { directory: cfg.directory },
      });
      if (!info?.id) throw new Error("no session id in response");
      rememberSession(cfg, info.id);
      return info.id;
    }
    throw new Error(`Failed to create session: ${(err as Error).message}`);
  }
}

export async function respondToPermission(
  cfg: ChannelConfig,
  sessionId: string,
  permissionId: string,
  response: "once" | "always" | "reject",
): Promise<void> {
  await postRaw(
    cfg,
    `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(permissionId)}/reply`,
    { decision: response },
  ).then(async (res) => {
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Failed to respond to permission: ${text || res.statusText}`);
    }
  });
}

export async function promptAsync(
  cfg: ChannelConfig,
  sessionId: string,
  text: string,
): Promise<void> {
  await post(cfg, `/api/session/${encodeURIComponent(sessionId)}/prompt`, { text });
}

export async function getSessionInfo(
  cfg: ChannelConfig,
  sessionId: string,
): Promise<Record<string, unknown>> {
  const url = new URL(`/api/session/${encodeURIComponent(sessionId)}`, cfg.serverUrl).href;
  const res = await fetch(url, { headers: headers(cfg) });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`session info failed (${res.status}): ${text.slice(0, 200) || res.statusText}`);
  }
  const json = (await res.json().catch(() => ({}))) as { data?: Record<string, unknown> };
  return json.data ?? (json as Record<string, unknown>);
}

export interface Part {
  id?: string;
  type?: string;
  text?: string;
  time?: { end?: string };
  name?: string;
  tool?: string;
  state?: { status?: string; title?: string; input?: Record<string, unknown> };
  messageID?: string;
  sessionID?: string;
}

export interface OpenCodeEvent {
  type: string;
  sessionID?: string;
  properties?: Record<string, unknown> & {
    sessionID?: string;
    id?: string;
    permission?: string;
    patterns?: string[];
    questions?: Array<{
      header?: string;
      question?: string;
      options?: Array<{ label: string; value: string }>;
    }>;
    description?: string;
    options?: Array<{ label: string; value: string }>;
    error?: { message?: string };
    part?: Part;
    info?: { title?: string | null; id?: string; finish?: string };
  };
  part?: Part;
}

import { subscribe, rememberSession } from "./sse";

export { subscribe, rememberSession };
