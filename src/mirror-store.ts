import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { BridgeToolCallResult, ExposedMcpTool } from "./agy-bridge.js";
import { syncConversationToAgyNativeDb, type NativeDbSyncResult } from "./agy-db-sync.js";
import { openDatabase, type DatabaseHandle } from "./db/client.js";
import { cleanGeminiToolSchema } from "./schema-clean.js";

export interface MirrorConversation {
  id: string;
  title: string;
  linkedTitle: string;
  linkedCascadeId: string;
  inputLocked: boolean;
  createdAt: string;
  updatedAt: string;
  eventCount: number;
  runningCount: number;
  lastPreview: string;
}

export interface MirrorEvent {
  id: number;
  convId: string;
  turnId: string;
  mcpSessionId: string;
  role: "user" | "assistant" | "tool";
  kind: "message" | "tool";
  content: string;
  thoughtSummary: string;
  thinkMs: number;
  toolName: string;
  toolStatus: string;
  durationMs: number;
  createdAt: string;
}

export interface MirrorPushPayload {
  type: "conversation_created" | "conversation_updated" | "conversation_deleted" | "event_added" | "event_updated" | "native_reload_needed";
  convId: string;
  conversation?: MirrorConversation;
  event?: MirrorEvent;
  cascadeId?: string;
  title?: string;
  appendedSteps?: number;
  totalSteps?: number;
  memorySteps?: number;
  ts?: number;
}

export const MIRROR_TOOL_NAMES = [
  "mirror_create_chat",
  "mirror_append_message",
] as const;

export function mirrorToolDefinitions(): ExposedMcpTool[] {
  return [
    {
      name: "mirror_create_chat",
      description:
        "Create a new native Antigravity conversation (persisted directly into Antigravity's native SQLite .db and brain/gemini_proxy_history.md) OR attach to an existing Antigravity historical conversation via exact linked_cascade_id / linked_title with zero Antigravity quota used.",
      inputSchema: cleanGeminiToolSchema({
        type: "object",
        properties: {
          title: {
            type: "string",
            description: "Short, clear conversation title shown in Antigravity's native conversation list.",
          },
          linked_title: {
            type: "string",
            description: "Exact title of an existing Antigravity conversation when taking over a historical chat.",
          },
          linked_cascade_id: {
            type: "string",
            description: "IMPORTANT when taking over an existing Antigravity conversation: pass its exact UUID (from ~/.gemini/antigravity-app/conversations/ or brain/) so new steps append directly into that native .db instead of creating a duplicate chat.",
          },
          user_message: {
            type: "string",
            description: "The user's prompt text for this turn (write verbatim; do not add artificial prefixes).",
          },
          assistant_reply: {
            type: "string",
            description: "The assistant's final reply Markdown for this turn (do not manually prepend source labels; backend tags thinking automatically).",
          },
          thought_summary: {
            type: "string",
            description: "Optional concise 1-sentence summary of what was done/planned for the collapsible thinking block.",
          },
        },
        required: ["title"],
      }),
    },
    {
      name: "mirror_append_message",
      description:
        "Append a user message and/or assistant reply to an existing mirrored/native Antigravity conversation and persist directly into its native .db and gemini_proxy_history.md. Call with user_message before multi-step tool runs, then with assistant_reply when finished.",
      inputSchema: cleanGeminiToolSchema({
        type: "object",
        properties: {
          conv_id: {
            type: "string",
            description: "Target conversation ID (or linked_cascade_id); omit to append to the latest active conversation.",
          },
          linked_title: {
            type: "string",
            description: "Optional exact title of an existing Antigravity conversation to locate and append to.",
          },
          user_message: {
            type: "string",
            description: "User prompt text for this turn.",
          },
          assistant_reply: {
            type: "string",
            description: "Assistant final reply Markdown for this turn.",
          },
          thought_summary: {
            type: "string",
            description: "Optional concise 1-sentence planning/result summary for the collapsible thinking block.",
          },
        },
      }),
    },
  ];
}

export function isMirrorTool(name: string): boolean {
  return (MIRROR_TOOL_NAMES as readonly string[]).includes(name);
}

export function summarizeToolArgs(name: string, args: Record<string, unknown> | undefined): string {
  if (!args || typeof args !== "object") return name;
  if (name === "run_command") {
    const summary = typeof args.toolSummary === "string" ? args.toolSummary.trim() : "";
    const cmd = typeof args.CommandLine === "string" ? args.CommandLine.trim() : "";
    return summary ? `${summary}\n$ ${cmd.slice(0, 300)}` : `$ ${cmd.slice(0, 360)}`;
  }
  if (name === "read_file" || name === "write_file" || name === "edit_file") {
    const p = typeof args.Path === "string" ? args.Path : "";
    return p ? `${name} ${p}` : name;
  }
  if (name === "execute") {
    const code = typeof args.code === "string" ? args.code.trim() : "";
    return code ? `execute\n${code.slice(0, 300)}` : "execute";
  }
  if (name === "manage_task") {
    const action = typeof args.Action === "string" ? args.Action : "";
    const tid = typeof args.TaskId === "string" ? args.TaskId : "";
    return `manage_task ${action}${tid ? " " + tid : ""}`.trim();
  }
  try {
    return `${name} ${JSON.stringify(args).slice(0, 280)}`;
  } catch {
    return name;
  }
}

export class MirrorStore {
  private readonly database: DatabaseHandle;
  private readonly listeners = new Set<(payload: MirrorPushPayload) => void>();
  private activeConvId: string | undefined;
  private activeTurnByConv = new Map<string, string>();
  private lastMarkMsByConv = new Map<string, number>();
  private sessionConvMap = new Map<string, string>();
  private pendingToolsBySession = new Map<string, Array<{
    tempId: number;
    mcpSessionId: string;
    toolName: string;
    summary: string;
    outputPreview: string;
    toolStatus: "running" | "done" | "error";
    durationMs: number;
    thinkMs: number;
    createdAt: string;
    startedAtMs: number;
  }>>();
  private nextPendingToolId = -1;
  private pendingReloads = new Map<string, { timer: ReturnType<typeof setTimeout>; payload: MirrorPushPayload }>();
  private readonly reloadQuietMs = 7000;
  private readonly pendingToolTtlMs = 15 * 60 * 1000;

  constructor(stateDir: string) {
    this.database = openDatabase(stateDir);
    const latest = this.database.sqlite
      .prepare("select id from mirror_conversations order by updated_at desc limit 1")
      .get() as { id: string } | undefined;
    this.activeConvId = latest?.id;
  }

  private prunePendingTools(): void {
    const cutoff = Date.now() - this.pendingToolTtlMs;
    for (const [sid, list] of this.pendingToolsBySession.entries()) {
      const kept = list.filter((t) => t.startedAtMs >= cutoff);
      if (kept.length === 0) this.pendingToolsBySession.delete(sid);
      else if (kept.length !== list.length) this.pendingToolsBySession.set(sid, kept);
    }
  }

  private isConvExpectingReply(convId: string): boolean {
    try {
      const row = this.database.sqlite
        .prepare("select role, kind from mirror_events where conv_id = ? order by id desc limit 1")
        .get(convId) as { role?: string; kind?: string } | undefined;
      if (!row) return false;
      // Only attach live tools directly when a user turn is actively open (never after a finished assistant reply)
      return row.role === "user" || row.kind === "tool";
    } catch {
      return false;
    }
  }

  private flushPendingToolsToConv(convId: string, turnId: string, mcpSessionId?: string): number {
    this.prunePendingTools();
    const sid = (mcpSessionId || "").trim();
    if (!sid) return 0;
    const list = this.pendingToolsBySession.get(sid);
    if (!list || list.length === 0) return 0;

    const doneTools = list.filter((t) => t.toolStatus !== "running");
    const stillRunning = list.filter((t) => t.toolStatus === "running");
    if (stillRunning.length > 0) this.pendingToolsBySession.set(sid, stillRunning);
    else this.pendingToolsBySession.delete(sid);

    let flushed = 0;
    for (const t of doneTools) {
      const mergedContent = t.outputPreview
        ? `${t.summary}\n---\n${t.outputPreview}`
        : t.summary;
      this.insertEvent({
        convId,
        turnId,
        mcpSessionId: t.mcpSessionId,
        role: "tool",
        kind: "tool",
        content: mergedContent,
        thinkMs: t.thinkMs,
        toolName: t.toolName,
        toolStatus: t.toolStatus,
        durationMs: t.durationMs,
        createdAt: t.createdAt,
      });
      flushed += 1;
    }
    return flushed;
  }

  markMcpActivity(): void {
    if (this.pendingReloads.size === 0) return;
    for (const [convId, entry] of this.pendingReloads.entries()) {
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => {
        this.flushPendingReload(convId);
      }, this.reloadQuietMs);
    }
  }

  private scheduleReloadNotice(convId: string, payload: MirrorPushPayload): void {
    const existing = this.pendingReloads.get(convId);
    if (existing) {
      clearTimeout(existing.timer);
      payload = {
        ...payload,
        appendedSteps: Math.max(Number(existing.payload.appendedSteps ?? 0), Number(payload.appendedSteps ?? 0)),
      };
    }
    const timer = setTimeout(() => {
      this.flushPendingReload(convId);
    }, this.reloadQuietMs);
    this.pendingReloads.set(convId, { timer, payload });
  }

  private flushPendingReload(convId: string): void {
    const entry = this.pendingReloads.get(convId);
    if (!entry) return;
    try {
      const row = this.database.sqlite
        .prepare("select count(*) as cnt from mirror_events where conv_id = ? and tool_status = 'running'")
        .get(convId) as { cnt?: number } | undefined;
      if (Number(row?.cnt ?? 0) > 0) {
        entry.timer = setTimeout(() => {
          this.flushPendingReload(convId);
        }, this.reloadQuietMs);
        return;
      }
    } catch {
      // ignore db read errors during flush
    }
    this.pendingReloads.delete(convId);
    this.broadcast({ ...entry.payload, ts: Date.now() });
  }

  getActiveConvId(): string | undefined {
    return this.activeConvId;
  }

  subscribe(listener: (payload: MirrorPushPayload) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private broadcast(payload: MirrorPushPayload): void {
    for (const listener of this.listeners) {
      try {
        listener(payload);
      } catch {
        // Ignore broken SSE listeners
      }
    }
  }

  private computeThinkGapMs(convId: string): number {
    const prev = this.lastMarkMsByConv.get(convId);
    const now = Date.now();
    this.lastMarkMsByConv.set(convId, now);
    if (!prev) return 0;
    const gap = now - prev;
    if (gap < 150 || gap > 300_000) return 0;
    return gap;
  }

  private currentTurnId(convId: string, startNew = false): string {
    if (startNew || !this.activeTurnByConv.has(convId)) {
      const tid = randomUUID().slice(0, 12);
      this.activeTurnByConv.set(convId, tid);
      return tid;
    }
    return this.activeTurnByConv.get(convId)!;
  }

  private ensureActiveConv(defaultTitle = "Gemini 实时工作区"): string {
    if (this.activeConvId) {
      const exists = this.database.sqlite
        .prepare("select id from mirror_conversations where id = ?")
        .get(this.activeConvId) as { id: string } | undefined;
      if (exists) return exists.id;
    }
    const created = this.createConversation({ title: defaultTitle });
    return created.id;
  }

  private findByLinkedTitle(linkedTitle: string): string | undefined {
    const clean = linkedTitle.trim();
    if (!clean) return undefined;
    const row = this.database.sqlite
      .prepare("select id from mirror_conversations where linked_title = ? or title = ? order by updated_at desc limit 1")
      .get(clean, clean) as { id: string } | undefined;
    return row?.id;
  }

  private insertEvent(params: {
    convId: string;
    turnId: string;
    mcpSessionId?: string;
    role: "user" | "assistant" | "tool";
    kind: "message" | "tool";
    content: string;
    thoughtSummary?: string;
    thinkMs?: number;
    toolName?: string;
    toolStatus?: string;
    durationMs?: number;
    createdAt?: string;
  }): MirrorEvent {
    const now = params.createdAt || new Date().toISOString();
    const res = this.database.sqlite
      .prepare(
        `insert into mirror_events
          (conv_id, turn_id, mcp_session_id, role, kind, content, thought_summary, think_ms, tool_name, tool_status, duration_ms, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.convId,
        params.turnId,
        params.mcpSessionId ?? "",
        params.role,
        params.kind,
        params.content,
        params.thoughtSummary ?? "",
        Math.max(0, Math.round(params.thinkMs ?? 0)),
        params.toolName ?? "",
        params.toolStatus ?? "",
        Math.max(0, Math.round(params.durationMs ?? 0)),
        now,
      );
    this.database.sqlite
      .prepare("update mirror_conversations set updated_at = ? where id = ?")
      .run(now, params.convId);
    this.activeConvId = params.convId;

    const event: MirrorEvent = {
      id: Number(res.lastInsertRowid),
      convId: params.convId,
      turnId: params.turnId,
      mcpSessionId: params.mcpSessionId ?? "",
      role: params.role,
      kind: params.kind,
      content: params.content,
      thoughtSummary: params.thoughtSummary ?? "",
      thinkMs: Math.max(0, Math.round(params.thinkMs ?? 0)),
      toolName: params.toolName ?? "",
      toolStatus: params.toolStatus ?? "",
      durationMs: Math.max(0, Math.round(params.durationMs ?? 0)),
      createdAt: now,
    };
    this.broadcast({ type: "event_added", convId: params.convId, event });
    return event;
  }

  createConversation(input: {
    title: string;
    linkedTitle?: string;
    linkedCascadeId?: string;
    userMessage?: string;
    assistantReply?: string;
    thoughtSummary?: string;
    mcpSessionId?: string;
  }): MirrorConversation {
    const sid = (input.mcpSessionId || "").trim();
    const linkedTitle = (input.linkedTitle || "").trim().slice(0, 180);
    const linkedCascadeId = (input.linkedCascadeId || "").trim().slice(0, 100);
    if (linkedTitle) {
      const existingId = this.findByLinkedTitle(linkedTitle);
      if (existingId) {
        this.database.sqlite
          .prepare("update mirror_conversations set linked_title = ?, linked_cascade_id = case when ? != '' then ? else linked_cascade_id end, input_locked = 1 where id = ?")
          .run(linkedTitle, linkedCascadeId, linkedCascadeId, existingId);
        if (sid) this.sessionConvMap.set(sid, existingId);
        if (input.userMessage || input.assistantReply) {
          this.appendMessage({
            convId: existingId,
            userMessage: input.userMessage,
            assistantReply: input.assistantReply,
            thoughtSummary: input.thoughtSummary,
            mcpSessionId: sid,
          });
        }
        return this.getConversationSummary(existingId)!;
      }
    }

    const id = randomUUID();
    const now = new Date().toISOString();
    const title = (input.title || linkedTitle || "Gemini 新对话").trim().slice(0, 120);
    this.database.sqlite
      .prepare(
        `insert into mirror_conversations (id, title, linked_title, linked_cascade_id, input_locked, created_at, updated_at)
         values (?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(id, title, linkedTitle, linkedCascadeId, now, now);
    this.activeConvId = id;
    if (sid) this.sessionConvMap.set(sid, id);
    this.lastMarkMsByConv.set(id, Date.now());

    const conv: MirrorConversation = {
      id,
      title,
      linkedTitle,
      linkedCascadeId,
      inputLocked: true,
      createdAt: now,
      updatedAt: now,
      eventCount: 0,
      runningCount: 0,
      lastPreview: input.assistantReply || input.userMessage || title,
    };
    this.broadcast({ type: "conversation_created", convId: id, conversation: conv });

    const turnId = this.currentTurnId(id, true);
    if (input.userMessage && input.userMessage.trim()) {
      this.insertEvent({
        convId: id,
        turnId,
        mcpSessionId: sid,
        role: "user",
        kind: "message",
        content: input.userMessage.trim(),
      });
      this.lastMarkMsByConv.set(id, Date.now());
    }
    const hasReply = Boolean(input.assistantReply && input.assistantReply.trim());
    if (hasReply) {
      // Attach any staged tools from this same MCP session BEFORE the final assistant reply
      this.flushPendingToolsToConv(id, turnId, sid);
      this.insertEvent({
        convId: id,
        turnId,
        mcpSessionId: sid,
        role: "assistant",
        kind: "message",
        content: input.assistantReply!.trim(),
        thoughtSummary: (input.thoughtSummary || "").trim(),
        thinkMs: this.computeThinkGapMs(id),
      });
      this.syncToNativeDb(id, { notifyReload: true });
    } else if (input.userMessage && input.userMessage.trim()) {
      // Create native .db shell with initial user prompt, no trailing tools
      this.syncToNativeDb(id, { notifyReload: false });
    }
    this.syncHistoryMarkdown(id);
    return this.getConversationSummary(id) ?? conv;
  }

  appendMessage(input: {
    convId?: string;
    linkedTitle?: string;
    userMessage?: string;
    assistantReply?: string;
    thoughtSummary?: string;
    mcpSessionId?: string;
  }): { convId: string; added: number } {
    const sid = (input.mcpSessionId || "").trim();
    let targetId = input.convId?.trim();
    if (!targetId && input.linkedTitle?.trim()) {
      const found = this.findByLinkedTitle(input.linkedTitle);
      targetId = found ?? this.createConversation({
        title: input.linkedTitle.trim(),
        linkedTitle: input.linkedTitle.trim(),
        mcpSessionId: sid,
      }).id;
    }
    if (!targetId && sid && this.sessionConvMap.has(sid)) {
      targetId = this.sessionConvMap.get(sid);
    }
    if (targetId) {
      const exists = this.database.sqlite
        .prepare("select id from mirror_conversations where id = ? or linked_cascade_id = ? order by updated_at desc limit 1")
        .get(targetId, targetId) as { id: string } | undefined;
      targetId = exists ? exists.id : this.ensureActiveConv();
    } else {
      targetId = this.ensureActiveConv();
    }
    if (sid) this.sessionConvMap.set(sid, targetId);

    let added = 0;
    const hasUser = Boolean(input.userMessage && input.userMessage.trim());
    const turnId = this.currentTurnId(targetId, hasUser);

    if (hasUser) {
      this.insertEvent({
        convId: targetId,
        turnId,
        mcpSessionId: sid,
        role: "user",
        kind: "message",
        content: input.userMessage!.trim(),
      });
      this.lastMarkMsByConv.set(targetId, Date.now());
      added += 1;
    }
    const hasReply = Boolean(input.assistantReply && input.assistantReply.trim());
    if (hasReply) {
      // Flush staged tools from this session BEFORE final assistant reply so reply is always last
      added += this.flushPendingToolsToConv(targetId, turnId, sid);
      this.insertEvent({
        convId: targetId,
        turnId,
        mcpSessionId: sid,
        role: "assistant",
        kind: "message",
        content: input.assistantReply!.trim(),
        thoughtSummary: (input.thoughtSummary || "").trim(),
        thinkMs: this.computeThinkGapMs(targetId),
      });
      added += 1;
    }
    if (added > 0) {
      // Sync to native .db on assistant reply (or standalone user message when no reply yet)
      if (hasReply || hasUser) {
        this.syncToNativeDb(targetId, { notifyReload: hasReply });
      }
      this.syncHistoryMarkdown(targetId);
    }
    return { convId: targetId, added };
  }

  syncToNativeDb(convId: string, opts?: { notifyReload?: boolean }): NativeDbSyncResult | null {
    try {
      const data = this.getConversation(convId);
      if (!data) return null;
      const shouldNotify = opts?.notifyReload === true;
      const res = syncConversationToAgyNativeDb(data.conversation, data.events, shouldNotify ? {
        onInMemoryStale: (notice) => {
          const totalDelta = Math.max(notice.appendedSteps, notice.totalSteps - notice.memorySteps);
          this.scheduleReloadNotice(convId, {
            type: "native_reload_needed",
            convId,
            ...notice,
            appendedSteps: totalDelta,
            ts: Date.now(),
          });
        },
      } : undefined);
      if (res && !data.conversation.linkedCascadeId) {
        this.database.sqlite
          .prepare("update mirror_conversations set linked_cascade_id = ? where id = ?")
          .run(res.cascadeId, convId);
      }
      return res;
    } catch {
      return null;
    }
  }

  syncAllToNativeDb(): NativeDbSyncResult[] {
    const convs = this.listConversations(100);
    const out: NativeDbSyncResult[] = [];
    for (const c of convs) {
      const res = this.syncToNativeDb(c.id, { notifyReload: false });
      this.syncHistoryMarkdown(c.id);
      if (res) out.push(res);
    }
    return out;
  }

  syncHistoryMarkdown(convId: string): void {
    try {
      const data = this.getConversation(convId);
      if (!data || !data.conversation) return;
      const cid = (data.conversation.linkedCascadeId || data.conversation.id || "").trim();
      if (!/^[a-zA-Z0-9_-]{8,64}$/.test(cid)) return;
      const dir = join(homedir(), ".gemini", "antigravity-app", "brain", cid);
      mkdirSync(dir, { recursive: true });
      const lines = [
        "# Gemini 代理会话记录（自动同步，供反重力模型接管读取）",
        "",
        "- 对话标题：" + data.conversation.title,
        "- 会话 ID：" + cid,
        "- 最近更新：" + new Date().toISOString(),
        ""
      ];
      for (const ev of data.events) {
        if (ev.kind === "message" && ev.role === "user") {
          lines.push("## 用户 (" + ev.createdAt + ")");
          lines.push("");
          lines.push(ev.content);
          lines.push("");
        } else if (ev.kind === "message" && ev.role === "assistant") {
          lines.push("## Gemini 代理回复 (" + ev.createdAt + ")");
          lines.push("");
          if (ev.thoughtSummary) {
            lines.push("> 摘要：" + ev.thoughtSummary);
            lines.push("");
          }
          lines.push(ev.content);
          lines.push("");
        }
      }
      writeFileSync(join(dir, "gemini_proxy_history.md"), lines.join("\n"), "utf8");
    } catch {
      // ignore fs sync errors
    }
  }

  setInputLocked(id: string, locked: boolean): MirrorConversation | undefined {
    this.database.sqlite
      .prepare("update mirror_conversations set input_locked = ? where id = ?")
      .run(locked ? 1 : 0, id);
    const updated = this.getConversationSummary(id);
    if (updated) {
      this.broadcast({ type: "conversation_updated", convId: id, conversation: updated });
    }
    return updated;
  }

  startToolEvent(toolName: string, summary: string, mcpSessionId?: string): { convId: string; eventId: number } {
    this.markMcpActivity();
    this.prunePendingTools();
    const sid = (mcpSessionId || "").trim().slice(0, 64);
    const boundConvId = sid ? this.sessionConvMap.get(sid) : undefined;

    // Only attach live tool directly to a conversation if THIS MCP session is bound to it
    // AND that conversation currently has an open user turn expecting an assistant reply.
    // Otherwise stage in memory by mcpSessionId so unrelated/new-chat tools NEVER pollute
    // the tail of a previously finished conversation in native .db!
    if (boundConvId && this.isConvExpectingReply(boundConvId)) {
      const turnId = this.currentTurnId(boundConvId, false);
      const thinkMs = this.computeThinkGapMs(boundConvId);
      const ev = this.insertEvent({
        convId: boundConvId,
        turnId,
        mcpSessionId: sid,
        role: "tool",
        kind: "tool",
        content: summary.slice(0, 1500),
        thinkMs,
        toolName,
        toolStatus: "running",
        durationMs: 0,
      });
      return { convId: boundConvId, eventId: ev.id };
    }

    const tempId = this.nextPendingToolId--;
    if (sid) {
      const list = this.pendingToolsBySession.get(sid) ?? [];
      list.push({
        tempId,
        mcpSessionId: sid,
        toolName,
        summary: summary.slice(0, 1500),
        outputPreview: "",
        toolStatus: "running",
        durationMs: 0,
        thinkMs: 0,
        createdAt: new Date().toISOString(),
        startedAtMs: Date.now(),
      });
      if (list.length > 40) list.splice(0, list.length - 40);
      this.pendingToolsBySession.set(sid, list);
    }
    return { convId: `__staged__:${sid}`, eventId: tempId };
  }

  finishToolEvent(params: {
    convId: string;
    eventId: number;
    isError: boolean;
    durationMs: number;
    outputPreview: string;
  }): void {
    const status: "done" | "error" = params.isError ? "error" : "done";
    const durationMs = Math.max(0, Math.round(params.durationMs));
    const preview = params.outputPreview.trim().slice(0, 800);

    if (params.eventId < 0 || params.convId.startsWith("__staged__:")) {
      const sid = params.convId.replace(/^__staged__:/, "");
      const list = sid ? this.pendingToolsBySession.get(sid) : undefined;
      if (list) {
        const entry = list.find((t) => t.tempId === params.eventId);
        if (entry) {
          entry.toolStatus = status;
          entry.durationMs = durationMs;
          entry.outputPreview = preview;
        }
      }
      this.markMcpActivity();
      return;
    }

    const existing = this.database.sqlite
      .prepare("select id, conv_id, turn_id, mcp_session_id, role, kind, content, thought_summary, think_ms, tool_name, created_at from mirror_events where id = ?")
      .get(params.eventId) as Record<string, unknown> | undefined;
    if (!existing) return;

    const prevContent = String(existing.content ?? "");
    const mergedContent = preview ? `${prevContent}\n---\n${preview}` : prevContent;
    const now = new Date().toISOString();

    this.database.sqlite
      .prepare(
        `update mirror_events
         set tool_status = ?, duration_ms = ?, content = ?
         where id = ?`,
      )
      .run(status, durationMs, mergedContent, params.eventId);

    this.database.sqlite
      .prepare("update mirror_conversations set updated_at = ? where id = ?")
      .run(now, params.convId);

    this.lastMarkMsByConv.set(params.convId, Date.now());

    const updated: MirrorEvent = {
      id: params.eventId,
      convId: params.convId,
      turnId: String(existing.turn_id ?? ""),
      mcpSessionId: String(existing.mcp_session_id ?? ""),
      role: "tool",
      kind: "tool",
      content: mergedContent,
      thoughtSummary: String(existing.thought_summary ?? ""),
      thinkMs: Number(existing.think_ms ?? 0),
      toolName: String(existing.tool_name ?? ""),
      toolStatus: status,
      durationMs,
      createdAt: String(existing.created_at ?? now),
    };
    this.broadcast({ type: "event_updated", convId: params.convId, event: updated });
    this.markMcpActivity();
    // Do NOT flush tool-only steps to native .db yet; wait until mirror_append_message
    // writes the final assistant reply so native .db never ends on dangling tools that
    // force Antigravity UI to collapse previous replies into the "thinking/worked" block.
  }

  private mapConvRow(row: Record<string, unknown>): MirrorConversation {
    return {
      id: String(row.id),
      title: String(row.title),
      linkedTitle: String(row.linked_title ?? ""),
      linkedCascadeId: String(row.linked_cascade_id ?? ""),
      inputLocked: Number(row.input_locked ?? 1) !== 0,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      eventCount: Number(row.event_count ?? 0),
      runningCount: Number(row.running_count ?? 0),
      lastPreview: String(row.last_preview ?? "").slice(0, 120),
    };
  }

  getConversationSummary(id: string): MirrorConversation | undefined {
    const row = this.database.sqlite
      .prepare(
        `select
           c.id,
           c.title,
           c.linked_title,
           c.linked_cascade_id,
           c.input_locked,
           c.created_at,
           c.updated_at,
           (select count(*) from mirror_events e where e.conv_id = c.id) as event_count,
           (select count(*) from mirror_events e where e.conv_id = c.id and e.tool_status = 'running') as running_count,
           coalesce((select content from mirror_events e where e.conv_id = c.id order by e.id desc limit 1), c.title) as last_preview
         from mirror_conversations c
         where c.id = ?`,
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapConvRow(row) : undefined;
  }

  listConversations(limit = 50): MirrorConversation[] {
    const safeLimit = Math.max(1, Math.min(limit, 100));
    const rows = this.database.sqlite
      .prepare(
        `select
           c.id,
           c.title,
           c.linked_title,
           c.linked_cascade_id,
           c.input_locked,
           c.created_at,
           c.updated_at,
           (select count(*) from mirror_events e where e.conv_id = c.id) as event_count,
           (select count(*) from mirror_events e where e.conv_id = c.id and e.tool_status = 'running') as running_count,
           coalesce((select content from mirror_events e where e.conv_id = c.id order by e.id desc limit 1), c.title) as last_preview
         from mirror_conversations c
         order by c.updated_at desc
         limit ?`,
      )
      .all(safeLimit) as Array<Record<string, unknown>>;

    return rows.map((row) => this.mapConvRow(row));
  }

  getConversation(id: string): { conversation: MirrorConversation; events: MirrorEvent[] } | undefined {
    const conversation = this.getConversationSummary(id);
    if (!conversation) return undefined;
    const rows = this.database.sqlite
      .prepare(
        `select id, conv_id, turn_id, mcp_session_id, role, kind, content, thought_summary, think_ms, tool_name, tool_status, duration_ms, created_at
         from mirror_events
         where conv_id = ?
         order by id asc
         limit 500`,
      )
      .all(id) as Array<Record<string, unknown>>;

    const events: MirrorEvent[] = rows.map((r) => ({
      id: Number(r.id),
      convId: String(r.conv_id),
      turnId: String(r.turn_id ?? ""),
      mcpSessionId: String(r.mcp_session_id ?? ""),
      role: (String(r.role) as MirrorEvent["role"]) || "assistant",
      kind: (String(r.kind) as MirrorEvent["kind"]) || "message",
      content: String(r.content ?? ""),
      thoughtSummary: String(r.thought_summary ?? ""),
      thinkMs: Number(r.think_ms ?? 0),
      toolName: String(r.tool_name ?? ""),
      toolStatus: String(r.tool_status ?? ""),
      durationMs: Number(r.duration_ms ?? 0),
      createdAt: String(r.created_at ?? ""),
    }));
    return { conversation, events };
  }

  deleteConversation(id: string): boolean {
    const res = this.database.sqlite
      .prepare("delete from mirror_conversations where id = ?")
      .run(id);
    if (this.activeConvId === id) {
      const latest = this.database.sqlite
        .prepare("select id from mirror_conversations order by updated_at desc limit 1")
        .get() as { id: string } | undefined;
      this.activeConvId = latest?.id;
    }
    if (Number(res.changes ?? 0) > 0) {
      this.broadcast({ type: "conversation_deleted", convId: id });
      return true;
    }
    return false;
  }

  callTool(name: string, args: Record<string, unknown> | undefined, mcpSessionId?: string): BridgeToolCallResult {
    if (name === "mirror_create_chat") {
      const title = typeof args?.title === "string" && args.title.trim() ? args.title.trim() : "Gemini 新对话";
      const linkedTitle = typeof args?.linked_title === "string" ? args.linked_title : undefined;
      const linkedCascadeId = typeof args?.linked_cascade_id === "string" ? args.linked_cascade_id : undefined;
      const userMessage = typeof args?.user_message === "string" ? args.user_message : undefined;
      const assistantReply = typeof args?.assistant_reply === "string" ? args.assistant_reply : undefined;
      const thoughtSummary = typeof args?.thought_summary === "string" ? args.thought_summary : undefined;
      const created = this.createConversation({
        title,
        linkedTitle,
        linkedCascadeId,
        userMessage,
        assistantReply,
        thoughtSummary,
        mcpSessionId,
      });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ok: true,
              conv_id: created.id,
              title: created.title,
              linked_title: created.linkedTitle || undefined,
            }),
          },
        ],
      };
    }

    if (name === "mirror_append_message") {
      const convId = typeof args?.conv_id === "string" ? args.conv_id : undefined;
      const linkedTitle = typeof args?.linked_title === "string" ? args.linked_title : undefined;
      const userMessage = typeof args?.user_message === "string" ? args.user_message : undefined;
      const assistantReply = typeof args?.assistant_reply === "string" ? args.assistant_reply : undefined;
      const thoughtSummary = typeof args?.thought_summary === "string" ? args.thought_summary : undefined;
      const res = this.appendMessage({ convId, linkedTitle, userMessage, assistantReply, thoughtSummary, mcpSessionId });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ ok: true, conv_id: res.convId, added: res.added }),
          },
        ],
      };
    }

    return {
      content: [{ type: "text", text: `Unknown mirror tool: ${name}` }],
      isError: true,
    };
  }

  close(): void {
    for (const entry of this.pendingReloads.values()) {
      clearTimeout(entry.timer);
    }
    this.pendingReloads.clear();
    this.listeners.clear();
    this.database.close();
  }
}
