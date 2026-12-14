import type { Part } from "../opencode";
import { splitContent } from "./splitContent";

export interface FileAttachment {
  name: string;
  content: Buffer;
}

export type FileFetchResult =
  | { ok: true; file: FileAttachment }
  | { ok: false; path: string; error: string };

export interface MessageRef {
  edit(content: string): void;
}

export interface SendMessageOptions {
  channelId: string;
  content: string;
  attachments?: FileAttachment[];
  onSent?: () => void;
  flags?: number;
}

export interface ThreadCoreDelegate {
  sendMessage(options: SendMessageOptions): MessageRef;
  showTyping(): void;
  fetchFile(path: string, onResult: (result: FileFetchResult) => void): void;
}

export interface OpenCodeEvent {
  type: string;
  sessionID?: string;
  properties?: Record<string, unknown>;
  part?: Part;
}

export function formatFooter(info: Record<string, unknown>): string | undefined {
  const modelID = info.modelID as string | undefined;
  const finish = info.finish as string | undefined;
  const role = info.role as string | undefined;
  const time = info.time as Record<string, unknown> | undefined;
  if (role !== "assistant" || finish === "tool-calls" || !modelID) return;
  if (!time?.completed) return;
  return `*${modelID}*`;
}

function getPart(event: OpenCodeEvent): Part | undefined {
  const props = event.properties as Record<string, unknown> | undefined;
  return (props?.part as Part | undefined) ?? event.part;
}

function baseName(p: unknown): string {
  return String(p ?? "").split("/").pop() || String(p ?? "");
}

function firstLine(s: unknown, max = 90): string {
  const line = String(s ?? "").split("\n")[0] ?? "";
  return line.length > max ? line.slice(0, max) + "…" : line;
}

function formatToolPart(part: {
  name?: string;
  tool?: string;
  state?: { title?: string; input?: Record<string, unknown>; status?: string; error?: string };
}): string {
  const tool = part.tool ?? part.name ?? "tool";
  const input = part.state?.input ?? {};
  const failed = part.state?.status === "error";
  const errSuffix = failed ? " ❌" : "";
  // opencode v2 native names first (shell/read/write/edit + path/command inputs)
  if (tool === "shell" || tool === "bash") {
    const cmd = (input as Record<string, string>).command ?? "";
    return `💻 ${firstLine(cmd) || "terminal"}${errSuffix}`;
  }
  if (tool === "read") {
    const extra =
      (input as Record<string, unknown>).limit != null
        ? ` (first ${(input as Record<string, unknown>).limit} lines)`
        : "";
    return `📖 Reading *${baseName((input as Record<string, unknown>).path ?? (input as Record<string, unknown>).file ?? (input as Record<string, unknown>).filePath)}*${extra}${errSuffix}`;
  }
  if (tool === "write") {
    return `📝 Writing *${baseName((input as Record<string, unknown>).path ?? (input as Record<string, unknown>).file ?? (input as Record<string, unknown>).filePath)}*${errSuffix}`;
  }
  if (tool === "edit" || tool === "apply_patch") {
    return `📝 Editing *${baseName((input as Record<string, unknown>).path ?? (input as Record<string, unknown>).file ?? (input as Record<string, unknown>).filePath)}*${errSuffix}`;
  }
  if (tool === "glob") return `🔎 *${String((input as Record<string, unknown>).pattern ?? "")}*${errSuffix}`;
  if (tool === "grep") return `🔎 *${String((input as Record<string, unknown>).pattern ?? "")}*${errSuffix}`;
  if (tool === "skill")
    return `📚 Reading skill _${String((input as Record<string, unknown>).name ?? "")}_${errSuffix}`;
  if (tool === "task" && (input as Record<string, unknown>).description)
    return `📋 ${String((input as Record<string, unknown>).description)}${errSuffix}`;
  if (tool === "webfetch" || tool === "web_search")
    return `🌐 ${String((input as Record<string, unknown>).url ?? (input as Record<string, unknown>).query ?? "")}${errSuffix}`;
  if (tool === "list") return `📁 *${baseName((input as Record<string, unknown>).path ?? "")}*${errSuffix}`;
  const description =
    part.state?.title || ((input as Record<string, string>)?.description ?? "");
  if (description) return `┣ ${tool} — ${firstLine(description, 80)}${errSuffix}`;
  return `┣ ${tool}${errSuffix}`;
}

const DISCORD_MAX_MESSAGE_LENGTH = 2000;

export class ThreadCore {
  private channelId: string;
  private delegate: ThreadCoreDelegate;
  private lastTextRef: MessageRef | null = null;
  private lastTextCleanText: string | null = null;
  private toolRef: MessageRef | null = null;
  private toolParts = new Map<string, Part>();

  constructor(channelId: string, delegate: ThreadCoreDelegate) {
    this.channelId = channelId;
    this.delegate = delegate;
  }

  private buildToolComposite(): string {
    return [...this.toolParts.values()]
      .filter((p) => p.state?.status !== "pending")
      .map(formatToolPart)
      .join("\n");
  }

  handleOpenCodeEvent(event: OpenCodeEvent): void {
    const part = getPart(event);
    if (event.type === "message.part.updated" && part) {
      const messageID = part.messageID;
      if (part.type === "text" && part.time?.end && part.text?.trim() && messageID) {
        this.toolRef = null;
        this.toolParts.clear();
        const { cleanText, paths } = this.parseAttachmentTags(part.text.trim());
        const content = `⬥ ${cleanText}`;
        this.lastTextCleanText = cleanText;
        this.lastTextRef = this.sendContent(content, undefined, () => {
          if (paths.length > 0) {
            this.startAttachmentBatch(this.channelId, paths);
          }
        });
      } else if (part.type === "tool" && messageID) {
        if (part.state?.status === "pending") return;
        if (part.id) {
          this.toolParts.set(part.id, part);
        }
        const composite = this.buildToolComposite();
        if (this.toolRef && composite.length <= DISCORD_MAX_MESSAGE_LENGTH) {
          this.toolRef.edit(composite);
        } else {
          this.toolRef = null;
          this.toolParts.clear();
          if (part.id) this.toolParts.set(part.id, part);
          this.toolRef = this.delegate.sendMessage({
            channelId: this.channelId,
            content: this.buildToolComposite(),
            flags: 1 << 12,
          });
        }
      } else {
        this.delegate.showTyping();
      }
    } else if (event.type === "message.updated") {
      const props = event.properties as Record<string, unknown> | undefined;
      const info = props?.info as Record<string, unknown> | undefined;
      if (!info) return;
      const infoId = info.id as string | undefined;
      if (!infoId) return;

      const footer = formatFooter(info);

      if (this.lastTextRef && footer) {
        const fullContent = `⬥ ${this.lastTextCleanText} — ${footer}`;
        if (fullContent.length <= DISCORD_MAX_MESSAGE_LENGTH) {
          this.lastTextRef.edit(fullContent);
          this.lastTextRef = null;
          this.lastTextCleanText = null;
          return;
        }
      }

      if (footer) {
        this.sendContent(`— ${footer}`);
      }

      if (info.finish === "stop") {
        this.toolRef = null;
        this.toolParts.clear();
      }
    }
  }

  private sendContent(
    content: string,
    attachments?: FileAttachment[],
    onAllSent?: () => void,
    flags?: number,
  ): MessageRef {
    const chunks = splitContent(content);
    let firstRef: MessageRef | undefined;
    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      const opts: SendMessageOptions = {
        channelId: this.channelId,
        content: chunks[i]!,
        flags,
      };
      if (isLast && attachments) {
        opts.attachments = attachments;
      }
      const ref = this.delegate.sendMessage(opts);
      if (!firstRef) firstRef = ref;
      if (isLast) {
        onAllSent?.();
      }
    }
    return firstRef!;
  }

  private parseAttachmentTags(text: string): { cleanText: string; paths: string[] } {
    const paths: string[] = [];
    let cleanText = text.replace(
      /<discord-attach>([^<]+)<\/discord-attach>/g,
      (_match, path: string) => {
        paths.push(path.trim());
        return `📎 ${path.trim()}`;
      },
    );
    // hermes-style MEDIA:/abs/path links: intercept and send as real attachments
    cleanText = cleanText.replace(
      /(?:^|\s)MEDIA:(\/[^\s<>\)\]]+)/g,
      (match, path: string) => {
        paths.push(path.trim());
        return match.replace(`MEDIA:${path}`, `📎 ${path.trim()}`);
      },
    );
    return { cleanText, paths };
  }

  private startAttachmentBatch(channelId: string, paths: string[]): void {
    const total = paths.length;
    let completed = 0;
    const results: FileFetchResult[] = new Array(total);

    for (let i = 0; i < total; i++) {
      const index = i;
      const path: string = paths[i]!;
      this.delegate.fetchFile(path, (result) => {
        results[index] = result;
        completed++;
        if (completed === total) {
          this.sendAttachmentResults(channelId, results);
        }
      });
    }
  }

  private sendAttachmentResults(channelId: string, results: FileFetchResult[]): void {
    const chunkSize = 10;
    for (let i = 0; i < results.length; i += chunkSize) {
      this.sendAttachmentChunk(channelId, results.slice(i, i + chunkSize));
    }
  }

  private sendAttachmentChunk(channelId: string, results: FileFetchResult[]): void {
    const okFiles: FileAttachment[] = [];
    const lines: string[] = [];

    for (const r of results) {
      if (r.ok) {
        okFiles.push(r.file);
        lines.push(`✅ ${r.file.name}`);
      } else {
        lines.push(`⚠️ ${r.path}: ${r.error}`);
      }
    }

    const text = `📎 ${lines.join("\n")}`;
    this.sendContent(text, okFiles);
  }
}
