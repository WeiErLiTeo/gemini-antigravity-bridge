import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type { MirrorConversation, MirrorEvent } from "./mirror-store.js";

const AGY_APP_DIR = join(homedir(), ".gemini", "antigravity-app");
const CONV_DIR = join(AGY_APP_DIR, "conversations");
const ANNO_DIR = join(AGY_APP_DIR, "annotations");
const DAEMON_DIR = join(AGY_APP_DIR, "daemon");
const SUMMARIES_DB = join(AGY_APP_DIR, "conversation_summaries.db");
const SUMMARIES_PB = join(AGY_APP_DIR, "agyhub_summaries_proto.pb");

// Serialize summary push notifications per conversation
const summaryPushChain = new Map<string, Promise<void>>();

const EVENT_TAG_PREFIX = "agy-gm-ev-";

// ===== Minimal Zero-Dependency Protobuf Wire Encoder/Decoder =====
function encVarint(value: number | bigint): Buffer {
  let v = typeof value === "bigint" ? value : BigInt(Math.trunc(value));
  if (v < 0n) v += 1n << 64n;
  const out: number[] = [];
  while (true) {
    const b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) out.push(b | 0x80);
    else {
      out.push(b);
      break;
    }
  }
  return Buffer.from(out);
}

function decVarint(buf: Buffer, offset: number): [bigint, number] {
  let shift = 0n;
  let val = 0n;
  let i = offset;
  while (i < buf.length) {
    const b = buf[i++]!;
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [val, i];
    shift += 7n;
  }
  throw new Error("Truncated varint");
}

function fVarint(fieldNum: number, val: number | bigint): Buffer {
  return Buffer.concat([encVarint((fieldNum << 3) | 0), encVarint(val)]);
}

function fBytes(fieldNum: number, data: Buffer | string): Buffer {
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  return Buffer.concat([encVarint((fieldNum << 3) | 2), encVarint(buf.length), buf]);
}

interface RawField {
  fn: number;
  wt: number;
  raw: Buffer;
}

function splitWireFields(buf: Buffer): RawField[] {
  const out: RawField[] = [];
  let i = 0;
  while (i < buf.length) {
    const start = i;
    const [tag, afterTag] = decVarint(buf, i);
    i = afterTag;
    const fn = Number(tag >> 3n);
    const wt = Number(tag & 7n);
    if (wt === 0) {
      [, i] = decVarint(buf, i);
    } else if (wt === 1) {
      i += 8;
    } else if (wt === 2) {
      const [len, afterLen] = decVarint(buf, i);
      i = afterLen + Number(len);
    } else if (wt === 5) {
      i += 4;
    } else {
      break;
    }
    out.push({ fn, wt, raw: buf.subarray(start, i) });
  }
  return out;
}

function encTimestamp(ms: number): Buffer {
  const safeMs = Number.isFinite(ms) && ms > 0 ? ms : Date.now();
  const sec = Math.floor(safeMs / 1000);
  const nanos = Math.floor((safeMs % 1000) * 1_000_000);
  return nanos > 0
    ? Buffer.concat([fVarint(1, sec), fVarint(2, nanos)])
    : fVarint(1, sec);
}

function parseIsoMs(iso: string | undefined): number {
  if (!iso) return Date.now();
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function formatSqliteTimestamp(ms: number): string {
  const d = new Date(Number.isFinite(ms) && ms > 0 ? ms : Date.now());
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.` +
    `${pad(d.getUTCMilliseconds(), 3)}000+00:00`
  );
}

function toFileUri(p: string): string {
  const clean = String(p || "").trim();
  if (!clean) return "";
  if (/^file:\/\//i.test(clean)) return clean;
  try {
    return pathToFileURL(clean).href;
  } catch {
    return "file://" + clean;
  }
}

function guessMime(path: string): string {
  const ext = String(path || "").split(".").pop()?.toLowerCase() ?? "";
  if (ext === "png") return "image/png";
  if (ext === "webp") return "image/webp";
  if (ext === "gif") return "image/gif";
  if (ext === "pdf") return "application/pdf";
  if (ext === "json") return "application/json";
  if (ext === "md") return "text/markdown";
  if (ext === "txt") return "text/plain";
  return "image/jpeg";
}

function extractLocalPath(text: string): string {
  const home = homedir();
  const s = String(text || "");
  if (home) {
    const idx = s.indexOf(home);
    if (idx >= 0) {
      const m = s.slice(idx).match(/^[^\s"'\)\],]+/);
      if (m) return m[0];
    }
  }
  const m = s.match(/(?:[A-Za-z]:\\[^\s"'\)\],]+|\/(?:Users|home|tmp|var|opt|srv|mnt)[^\s"'\)\],]+)/);
  return m ? m[0] : "";
}

function extractUserImages(raw: string): { text: string; images: Array<{ alt: string; path: string }> } {
  const images: Array<{ alt: string; path: string }> = [];
  const text = String(raw || "")
    .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_m, alt: string, path: string) => {
      images.push({ alt: alt || "image", path: path.trim() });
      return "";
    })
    .trim();
  return { text, images };
}

function normalizeAssistantMarkdown(raw: string): string {
  let s = String(raw || "");
  s = s.replace(/!\[([^\]]*)\]\((\/(?:Users|home|tmp|var|opt|data)[^)\s]*)\)/g, (_m, alt: string, p: string) => {
    return `![${alt}](${toFileUri(p)})`;
  });
  s = s.replace(/\[html:([^\]]+)\]\(([^)\s]+)\)/g, (_m, _label: string, p: string) => {
    return `<agent-embed src="${p.trim()}"></agent-embed>`;
  });
  s = s.replace(/\[file:([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, p: string) => {
    const clean = p.trim();
    const baseName = clean.split("/").pop() || label;
    return `[${baseName}](${toFileUri(clean)})`;
  });
  return s;
}

function encStepMetadata(trajId: string, cascadeId: string, stepIdx: number, ms: number, sourceVal: number, tag: string): Buffer {
  const srcInfo = Buffer.concat([
    fBytes(1, trajId),
    fVarint(2, stepIdx),
    fBytes(4, cascadeId),
  ]);
  return Buffer.concat([
    fBytes(1, encTimestamp(ms)),
    fVarint(3, sourceVal),
    fBytes(20, srcInfo),
    fBytes(35, tag),
  ]);
}

function encodeMirrorEventToStep(
  ev: MirrorEvent,
  trajId: string,
  cascadeId: string,
  stepIdx: number,
): { stepType: number; status: number; meta: Buffer; payload: Buffer } | null {
  const tag = `${EVENT_TAG_PREFIX}${ev.id}`;
  const ms = parseIsoMs(ev.createdAt);

  if (ev.kind === "message" && ev.role === "user") {
    const parsed = extractUserImages(ev.content);
    const displayText = parsed.text || (parsed.images.length ? "[图片]" : "");
    const meta = encStepMetadata(trajId, cascadeId, stepIdx, ms, 4, tag);
    const uiParts: Buffer[] = [fBytes(2, displayText)];
    if (parsed.text) {
      uiParts.push(fBytes(3, fBytes(1, parsed.text)));
    }
    for (const img of parsed.images) {
      const baseName = img.path.split("/").pop() || img.alt || "image";
      const mediaMsg = Buffer.concat([
        fBytes(1, guessMime(img.path)),
        fBytes(4, baseName),
        fBytes(5, toFileUri(img.path)),
      ]);
      uiParts.push(fBytes(9, mediaMsg));
    }
    uiParts.push(fBytes(19, tag));
    const uiBuf = Buffer.concat(uiParts);
    const payload = Buffer.concat([
      fVarint(1, 14),
      fVarint(4, 3),
      fBytes(5, meta),
      fBytes(19, uiBuf),
    ]);
    return { stepType: 14, status: 3, meta, payload };
  }

  if (ev.kind === "message" && ev.role === "assistant") {
    const md = normalizeAssistantMarkdown(ev.content);
    const meta = encStepMetadata(trajId, cascadeId, stepIdx, ms, 2, tag);
    const prParts: Buffer[] = [fBytes(1, md)];
    const rawThink = (ev.thoughtSummary || "").trim();
    const taggedThink = rawThink
      ? (rawThink.startsWith("[Gemini 网页端代理]") ? rawThink : `[Gemini 网页端代理] ${rawThink}`)
      : "[Gemini 网页端代理]";
    prParts.push(fBytes(3, taggedThink));
    prParts.push(fBytes(6, tag));
    prParts.push(fBytes(8, md));
    prParts.push(fVarint(12, 2)); // STOP_REASON_STOP_PATTERN / normal completion
    prParts.push(fBytes(15, tag));
    const prBuf = Buffer.concat(prParts);
    const payload = Buffer.concat([
      fVarint(1, 15),
      fVarint(4, 3),
      fBytes(5, meta),
      fBytes(20, prBuf),
    ]);
    return { stepType: 15, status: 3, meta, payload };
  }

  if (ev.kind === "tool") {
    // Only persist finished tools so we don't lock running spinners permanently in .db
    if (ev.toolStatus === "running") return null;
    const status = ev.toolStatus === "error" ? 7 : 3;
    const meta = encStepMetadata(trajId, cascadeId, stepIdx, ms, 2, tag);
    const tName = (ev.toolName || "").toLowerCase();
    const filePath = extractLocalPath(ev.content);

    if (tName === "read_file" && filePath) {
      const vfParts: Buffer[] = [
        fBytes(1, toFileUri(filePath)),
        fVarint(2, 0),
        fVarint(3, 0),
      ];
      if (filePath.includes("SKILL.md")) vfParts.push(fVarint(17, 1));
      const payload = Buffer.concat([
        fVarint(1, 8),
        fVarint(4, status),
        fBytes(5, meta),
        fBytes(14, Buffer.concat(vfParts)),
      ]);
      return { stepType: 8, status, meta, payload };
    }

    const firstLine = String(ev.content || "").split("\n")[0]?.slice(0, 160) ?? "";
    const cmdLine = (ev.toolName ? `[${ev.toolName}] ` : "") + firstLine;
    const rcParts: Buffer[] = [
      fBytes(23, cmdLine),
      fBytes(2, homedir()),
      fVarint(6, ev.toolStatus === "error" ? 1 : 0),
    ];
    const payload = Buffer.concat([
      fVarint(1, 21),
      fVarint(4, status),
      fBytes(5, meta),
      fBytes(28, Buffer.concat(rcParts)),
    ]);
    return { stepType: 21, status, meta, payload };
  }

  return null;
}

function escapePbtxtString(s: string): string {
  return String(s || "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "");
}

function initNewConversationDb(db: DatabaseSync, trajId: string, cascadeId: string, createdMs: number): Buffer {
  db.exec("PRAGMA journal_mode=WAL;");
  db.exec("PRAGMA user_version=1;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS trajectory_meta (
      trajectory_id text,
      cascade_id text,
      trajectory_type integer,
      source integer,
      PRIMARY KEY (trajectory_id)
    );
    CREATE TABLE IF NOT EXISTS steps (
      idx integer,
      step_type integer NOT NULL DEFAULT 0,
      status integer NOT NULL DEFAULT 0,
      has_subtrajectory numeric NOT NULL DEFAULT false,
      metadata blob,
      error_details blob,
      permissions blob,
      task_details blob,
      render_info blob,
      step_payload blob,
      step_format integer NOT NULL DEFAULT 0,
      PRIMARY KEY (idx)
    );
    CREATE INDEX IF NOT EXISTS idx_steps_status ON steps(status);
    CREATE INDEX IF NOT EXISTS idx_steps_step_type ON steps(step_type);
    CREATE TABLE IF NOT EXISTS gen_metadata (
      idx integer,
      data blob,
      size integer NOT NULL DEFAULT 0,
      PRIMARY KEY (idx)
    );
    CREATE TABLE IF NOT EXISTS executor_metadata (
      idx integer,
      data blob,
      PRIMARY KEY (idx)
    );
    CREATE TABLE IF NOT EXISTS parent_references (
      idx integer,
      data blob,
      PRIMARY KEY (idx)
    );
    CREATE TABLE IF NOT EXISTS trajectory_metadata_blob (
      id text DEFAULT "main",
      data blob,
      PRIMARY KEY (id)
    );
    CREATE TABLE IF NOT EXISTS battle_mode_infos (
      idx integer,
      data blob,
      PRIMARY KEY (idx)
    );
  `);
  db.prepare("INSERT OR REPLACE INTO trajectory_meta(trajectory_id, cascade_id, trajectory_type, source) VALUES(?, ?, 4, 1)")
    .run(trajId, cascadeId);
  const tmetaBlob = Buffer.concat([
    fBytes(2, encTimestamp(createdMs)),
    fBytes(3, randomUUID()),
    fBytes(6, cascadeId),
    fBytes(18, "outside-of-project"),
  ]);
  db.prepare("INSERT OR REPLACE INTO trajectory_metadata_blob(id, data) VALUES('main', ?)")
    .run(tmetaBlob);
  return tmetaBlob;
}

function collectExistingMirrorEventIds(db: DatabaseSync): Set<number> {
  const ids = new Set<number>();
  // Binary BLOB search in SQLite C layer (hex of "agy-gm-ev-"), safe with embedded 0x00 protobuf bytes
  const rows = db
    .prepare("SELECT metadata FROM steps WHERE metadata IS NOT NULL AND instr(metadata, X'6167792d676d2d65762d') > 0")
    .all() as Array<{ metadata: Uint8Array }>;
  const needle = Buffer.from(EVENT_TAG_PREFIX, "ascii");
  for (const row of rows) {
    if (!row.metadata) continue;
    const buf = Buffer.from(row.metadata);
    const pos = buf.indexOf(needle);
    if (pos < 0) continue;
    let end = pos + needle.length;
    while (end < buf.length && buf[end]! >= 48 && buf[end]! <= 57) end++;
    if (end > pos + needle.length) {
      const idNum = Number(buf.subarray(pos + needle.length, end).toString("ascii"));
      if (Number.isFinite(idNum) && idNum > 0) ids.add(idNum);
    }
  }
  return ids;
}

function patchRawSummaryProto(
  existingRaw: Buffer | null,
  params: {
    title: string;
    stepCount: number;
    lastModMs: number;
    trajId: string;
    createdMs: number;
    lastUserMs: number;
    lastUserStepIdx: number;
    tmetaBlob: Buffer;
  },
): Buffer {
  if (existingRaw && existingRaw.length > 0) {
    // Preserve all unknown/native fields while cleanly updating step_count, timestamps, and last_user_input_step_index
    const kept = splitWireFields(existingRaw).filter(
      (f) => f.fn !== 2 && f.fn !== 3 && f.fn !== 5 && f.fn !== 10 && f.fn !== 16,
    );
    const parts: Buffer[] = kept.map((f) => f.raw);
    parts.push(fVarint(2, params.stepCount));
    parts.push(fBytes(3, encTimestamp(params.lastModMs)));
    parts.push(fVarint(5, 1)); // CASCADE_RUN_STATUS_IDLE
    if (params.lastUserMs > 0) parts.push(fBytes(10, encTimestamp(params.lastUserMs)));
    if (params.lastUserStepIdx >= 0) parts.push(fVarint(16, params.lastUserStepIdx));
    return Buffer.concat(parts);
  }

  const annoMsg = Buffer.concat([
    fBytes(1, params.title),
    fBytes(7, encTimestamp(params.lastModMs)),
  ]);
  const parts: Buffer[] = [
    fBytes(1, params.title),
    fVarint(2, params.stepCount),
    fBytes(3, encTimestamp(params.lastModMs)),
    fBytes(4, params.trajId),
    fVarint(5, 1), // IDLE
    fBytes(7, encTimestamp(params.createdMs)),
  ];
  if (params.lastUserMs > 0) parts.push(fBytes(10, encTimestamp(params.lastUserMs)));
  parts.push(fBytes(15, annoMsg));
  if (params.lastUserStepIdx >= 0) parts.push(fVarint(16, params.lastUserStepIdx));
  parts.push(fBytes(17, params.tmetaBlob));
  parts.push(fVarint(22, 4)); // TRAJECTORY_TYPE_CASCADE
  parts.push(fVarint(28, 1)); // source
  return Buffer.concat(parts);
}

function rebuildSummariesPbFile(sumDb: DatabaseSync): void {
  try {
    const rows = sumDb
      .prepare("SELECT conversation_id, raw_summary FROM conversation_summaries WHERE raw_summary IS NOT NULL")
      .all() as Array<{ conversation_id: string; raw_summary: Uint8Array }>;
    const chunks: Buffer[] = [];
    for (const r of rows) {
      if (!r.conversation_id || !r.raw_summary) continue;
      const entry = Buffer.concat([
        fBytes(1, r.conversation_id),
        fBytes(2, Buffer.from(r.raw_summary)),
      ]);
      chunks.push(fBytes(1, entry));
    }
    const tmpPath = `${SUMMARIES_PB}.tmp.${process.pid}`;
    writeFileSync(tmpPath, Buffer.concat(chunks));
    renameSync(tmpPath, SUMMARIES_PB);
  } catch {
    // Non-fatal: conversation_summaries.db is primary
  }
}

export interface LiveLsEndpoint {
  pid?: number;
  httpPort: number;
  httpsPort?: number;
  csrfToken: string;
  startedAtMs?: number;
}

export function findRunningLanguageServer(): LiveLsEndpoint | null {
  try {
    if (!existsSync(DAEMON_DIR)) return null;
    const files = readdirSync(DAEMON_DIR)
      .filter((f) => /^hub_\d+\.json$/.test(f))
      .map((f) => {
        const p = join(DAEMON_DIR, f);
        let mtime = 0;
        try { mtime = statSync(p).mtimeMs; } catch {}
        return { p, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);

    for (const item of files.slice(0, 6)) {
      let info: { pid?: number; httpPort?: number; httpsPort?: number; csrfToken?: string } | null = null;
      try {
        info = JSON.parse(readFileSync(item.p, "utf8")) as { pid?: number; httpPort?: number; httpsPort?: number; csrfToken?: string };
      } catch {
        continue;
      }
      if (!info?.httpPort || !info?.csrfToken) continue;
      if (info.pid) {
        try { process.kill(info.pid, 0); } catch { continue; }
      }
      return {
        pid: info.pid,
        httpPort: info.httpPort,
        httpsPort: info.httpsPort,
        csrfToken: info.csrfToken,
        startedAtMs: item.mtime || undefined,
      };
    }
  } catch {
    // ignore
  }
  return null;
}

async function callLsRpc(
  ls: LiveLsEndpoint,
  path: string,
  body: Record<string, unknown>,
  timeoutMs = 3000,
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  const r = await fetch(`http://127.0.0.1:${ls.httpPort}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
      "x-antigravity-csrf-token": ls.csrfToken,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  let data: Record<string, unknown> = {};
  try {
    const txt = await r.text();
    if (txt) data = JSON.parse(txt) as Record<string, unknown>;
  } catch {}
  return { ok: r.ok, status: r.status, data };
}

function upsertSummaryRow(params: {
  cascadeId: string;
  title: string;
  totalSteps: number;
  lastModMs: number;
  lastUserMs: number;
  lastUserIdx: number;
  trajId: string;
  createdMs: number;
  tmetaBlob: Buffer;
  forceWrite?: boolean;
}): void {
  if (!existsSync(SUMMARIES_DB)) return;
  const sumDb = new DatabaseSync(SUMMARIES_DB);
  try {
    sumDb.exec("PRAGMA busy_timeout = 5000;");
    const existingSum = sumDb
      .prepare("SELECT step_count, last_user_input_time, last_user_input_step_index, raw_summary FROM conversation_summaries WHERE conversation_id = ?")
      .get(params.cascadeId) as {
        step_count?: number;
        last_user_input_time?: string;
        last_user_input_step_index?: number;
        raw_summary?: Uint8Array;
      } | undefined;

    if (!existingSum || params.forceWrite || Number(existingSum.step_count ?? 0) !== params.totalSteps) {
      const effUserIdx = params.lastUserIdx >= 0 ? params.lastUserIdx : Number(existingSum?.last_user_input_step_index ?? -1);
      const effUserMs = params.lastUserMs > 0 ? params.lastUserMs : params.lastModMs;
      const modSql = formatSqliteTimestamp(params.lastModMs);
      const userSql = params.lastUserMs > 0
        ? formatSqliteTimestamp(params.lastUserMs)
        : (existingSum?.last_user_input_time || modSql);

      const rawSummary = patchRawSummaryProto(
        existingSum?.raw_summary ? Buffer.from(existingSum.raw_summary) : null,
        {
          title: params.title,
          stepCount: params.totalSteps,
          lastModMs: params.lastModMs,
          trajId: params.trajId,
          createdMs: params.createdMs,
          lastUserMs: effUserMs,
          lastUserStepIdx: effUserIdx,
          tmetaBlob: params.tmetaBlob,
        },
      );

      if (existingSum) {
        sumDb.prepare(`
          UPDATE conversation_summaries
          SET step_count = ?,
              last_modified_time = ?,
              last_user_input_time = ?,
              last_user_input_step_index = ?,
              raw_summary = ?
          WHERE conversation_id = ?
        `).run(params.totalSteps, modSql, userSql, effUserIdx, rawSummary, params.cascadeId);
      } else {
        sumDb.prepare(`
          INSERT INTO conversation_summaries (
            conversation_id, title, preview, step_count, last_modified_time,
            workspace_uris, status, source, project_id, agent_name,
            parent_conversation_id, nesting_depth, battle_id, winning_conversation_id,
            not_fully_idle, killed, last_user_input_time, last_user_input_step_index,
            app_data_dir, raw_summary, group_id
          ) VALUES (
            ?, ?, ?, ?, ?,
            '', 'CASCADE_RUN_STATUS_IDLE', '', 'outside-of-project', '',
            '', 0, '', '',
            0, 0, ?, ?,
            'antigravity-app', ?, ''
          )
        `).run(params.cascadeId, params.title, params.title, params.totalSteps, modSql, userSql, effUserIdx, rawSummary);
      }
      rebuildSummariesPbFile(sumDb);
    }
  } finally {
    sumDb.close();
  }
}

export interface InMemoryStaleNotice {
  cascadeId: string;
  title: string;
  appendedSteps: number;
  totalSteps: number;
  memorySteps: number;
}

interface SummaryPushInfo {
  cascadeId: string;
  title: string;
  appendedSteps: number;
  totalSteps: number;
  lastModMs: number;
  lastUserMs: number;
  lastUserIdx: number;
  trajId: string;
  createdMs: number;
  tmetaBlob: Buffer;
  onInMemoryStale?: (notice: InMemoryStaleNotice) => void;
}

function readExistingProjectMeta(cascadeId: string): { projectId: string; title: string } {
  let projectId = "outside-of-project";
  let title = "";
  if (!existsSync(SUMMARIES_DB)) return { projectId, title };
  try {
    const sumDb = new DatabaseSync(SUMMARIES_DB);
    try {
      sumDb.exec("PRAGMA busy_timeout = 3000;");
      const row = sumDb
        .prepare("SELECT project_id, title FROM conversation_summaries WHERE conversation_id = ?")
        .get(cascadeId) as { project_id?: string; title?: string } | undefined;
      if (row?.project_id) projectId = row.project_id;
      if (row?.title) title = row.title;
    } finally {
      sumDb.close();
    }
  } catch {
    // ignore
  }
  return { projectId, title };
}

// Safely push updated summary directly to live LS via JetboxWriteSummary WITHOUT calling
// DeleteCascadeTrajectory (which permanently tombstones the ID in JetboxSummariesStore.deleted)
// and WITHOUT calling LoadTrajectory/GetCascadeTrajectorySteps (which would prematurely lock
// an unloaded conversation into CascadeManager memory before the user opens it).
async function pushSummaryToLiveLs(info: SummaryPushInfo): Promise<boolean> {
  const ls = findRunningLanguageServer();
  if (!ls) return false;

  const { cascadeId, totalSteps, lastModMs, lastUserMs, lastUserIdx, trajId, createdMs } = info;
  const meta = readExistingProjectMeta(cascadeId);
  const effTitle = (info.title || meta.title || "Gemini 新对话").trim();

  // Check if LS already has an in-memory summary we can merge with (GetAllCascadeTrajectories
  // ONLY returns already-resident trajectories and never forces loading a .db into memory)
  let baseSummary: Record<string, unknown> = {};
  let residentMemorySteps: number | null = null;
  const allRes = await callLsRpc(ls, "/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories", {}).catch(() => null);
  const residentMap = allRes?.ok ? (allRes.data.trajectorySummaries as Record<string, Record<string, unknown>> | undefined) : undefined;
  if (residentMap && residentMap[cascadeId]) {
    baseSummary = { ...residentMap[cascadeId] };
    residentMemorySteps = Number(residentMap[cascadeId].stepCount ?? 0);
  }

  const lastModIso = new Date(Number.isFinite(lastModMs) && lastModMs > 0 ? lastModMs : Date.now()).toISOString();
  const createdIso = new Date(Number.isFinite(createdMs) && createdMs > 0 ? createdMs : Date.now()).toISOString();
  const lastUserIso = lastUserMs > 0 ? new Date(lastUserMs).toISOString() : lastModIso;

  const existingAnnotations = (baseSummary.annotations && typeof baseSummary.annotations === "object")
    ? (baseSummary.annotations as Record<string, unknown>)
    : {};
  const existingTrajMeta = (baseSummary.trajectoryMetadata && typeof baseSummary.trajectoryMetadata === "object")
    ? (baseSummary.trajectoryMetadata as Record<string, unknown>)
    : {};

  const summaryPayload: Record<string, unknown> = {
    ...baseSummary,
    summary: (typeof baseSummary.summary === "string" && baseSummary.summary.trim()) ? baseSummary.summary : effTitle,
    stepCount: totalSteps,
    lastModifiedTime: lastModIso,
    trajectoryId: (typeof baseSummary.trajectoryId === "string" && baseSummary.trajectoryId) ? baseSummary.trajectoryId : trajId,
    status: (typeof baseSummary.status === "string" && baseSummary.status) ? baseSummary.status : "CASCADE_RUN_STATUS_IDLE",
    createdTime: (typeof baseSummary.createdTime === "string" && baseSummary.createdTime) ? baseSummary.createdTime : createdIso,
    lastUserInputTime: lastUserIso,
    ...(lastUserIdx >= 0 ? { lastUserInputStepIndex: lastUserIdx } : {}),
    annotations: {
      ...existingAnnotations,
      title: (typeof existingAnnotations.title === "string" && existingAnnotations.title.trim())
        ? existingAnnotations.title
        : effTitle,
    },
    trajectoryMetadata: {
      createdAt: createdIso,
      projectId: meta.projectId || "outside-of-project",
      ...existingTrajMeta,
    },
    trajectoryType: (typeof baseSummary.trajectoryType === "string" && baseSummary.trajectoryType)
      ? baseSummary.trajectoryType
      : "TRAJECTORY_TYPE_CASCADE",
  };

  const wRes = await callLsRpc(ls, "/exa.language_server_pb.LanguageServerService/JetboxWriteSummary", {
    cascadeId,
    summary: summaryPayload,
  }).catch(() => null);

  if (
    residentMemorySteps !== null
    && residentMemorySteps < totalSteps
    && typeof info.onInMemoryStale === "function"
  ) {
    try {
      info.onInMemoryStale({
        cascadeId,
        title: effTitle,
        appendedSteps: info.appendedSteps,
        totalSteps,
        memorySteps: residentMemorySteps,
      });
    } catch {
      // ignore callback errors
    }
  }
  return Boolean(wRes?.ok);
}

function scheduleLiveSummaryPush(info: SummaryPushInfo): Promise<boolean> {
  const prev = summaryPushChain.get(info.cascadeId) ?? Promise.resolve();
  let result = false;
  const next = prev
    .catch(() => {})
    .then(async () => {
      result = await pushSummaryToLiveLs(info);
    })
    .catch(() => {});
  summaryPushChain.set(info.cascadeId, next);
  return next.then(() => result);
}

export interface NativeDbSyncResult {
  cascadeId: string;
  createdNew: boolean;
  appendedSteps: number;
  totalSteps: number;
}

export function syncConversationToAgyNativeDb(
  conv: MirrorConversation,
  events: MirrorEvent[],
  options?: { onInMemoryStale?: (notice: InMemoryStaleNotice) => void },
): NativeDbSyncResult | null {
  if (!conv || !conv.id) return null;
  if (!existsSync(AGY_APP_DIR)) return null;

  mkdirSync(CONV_DIR, { recursive: true });
  mkdirSync(ANNO_DIR, { recursive: true });

  const cascadeId = (conv.linkedCascadeId && /^[0-9a-fA-F-]{8,64}$/.test(conv.linkedCascadeId.trim()))
    ? conv.linkedCascadeId.trim()
    : conv.id.trim();
  const dbPath = join(CONV_DIR, `${cascadeId}.db`);
  const existed = existsSync(dbPath);
  const createdMs = parseIsoMs(conv.createdAt);
  const title = (conv.title || conv.linkedTitle || "Gemini 新对话").trim();

  const db = new DatabaseSync(dbPath);
  let trajId = "";
  let tmetaBlob: Buffer = Buffer.alloc(0);
  let appended = 0;
  let totalSteps = 0;
  let lastUserIdx = -1;
  let lastUserMs = 0;
  let lastModMs = parseIsoMs(conv.updatedAt);

  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    if (!existed) {
      trajId = randomUUID();
      tmetaBlob = initNewConversationDb(db, trajId, cascadeId, createdMs);
    } else {
      const metaRow = db.prepare("SELECT trajectory_id FROM trajectory_meta LIMIT 1").get() as { trajectory_id?: string } | undefined;
      if (!metaRow || !metaRow.trajectory_id) {
        trajId = randomUUID();
        tmetaBlob = initNewConversationDb(db, trajId, cascadeId, createdMs);
      } else {
        trajId = metaRow.trajectory_id;
        const tmRow = db.prepare("SELECT data FROM trajectory_metadata_blob LIMIT 1").get() as { data?: Uint8Array } | undefined;
        tmetaBlob = tmRow?.data ? Buffer.from(tmRow.data) : Buffer.concat([
          fBytes(2, encTimestamp(createdMs)),
          fBytes(6, cascadeId),
          fBytes(18, "outside-of-project"),
        ]);
      }
    }

    const existingEventIds = collectExistingMirrorEventIds(db);
    const maxRow = db.prepare("SELECT COALESCE(MAX(idx), -1) AS max_idx, COUNT(*) AS cnt FROM steps").get() as { max_idx: number; cnt: number };
    let nextIdx = Number(maxRow.max_idx) + 1;

    // Hard guardrail against trailing tool pollution:
    // Never write dangling tool steps after the last assistant reply into native .db,
    // because Antigravity UI treats any PlannerResponse followed by tool steps as an
    // intermediate "thinking/worked" block and collapses the entire reply!
    let lastAssistantPos = -1;
    let lastUserPos = -1;
    for (let i = 0; i < events.length; i++) {
      const ev = events[i]!;
      if (ev.kind === "message" && ev.role === "assistant") lastAssistantPos = i;
      if (ev.kind === "message" && ev.role === "user") lastUserPos = i;
    }
    const cutoffPos = Math.max(lastAssistantPos, lastUserPos);
    const eligibleEvents = cutoffPos >= 0 ? events.slice(0, cutoffPos + 1) : [];

    // Group events cleanly: keep chronological order as recorded in mirror_events
    const insertStmt = db.prepare(
      "INSERT INTO steps(idx, step_type, status, has_subtrajectory, metadata, step_payload, step_format) VALUES(?, ?, ?, 0, ?, ?, 0)",
    );

    const toInsert: Array<{ idx: number; stepType: number; status: number; meta: Buffer; payload: Buffer; isUser: boolean; ms: number }> = [];
    for (let i = 0; i < eligibleEvents.length; i++) {
      const ev = eligibleEvents[i]!;
      if (existingEventIds.has(ev.id)) continue;
      // Skip orphan tool events that have no following assistant reply in the same turn
      if (ev.kind === "tool") {
        let hasFollowingAssistant = false;
        for (let j = i + 1; j < eligibleEvents.length; j++) {
          const nxt = eligibleEvents[j]!;
          if (nxt.kind === "message" && nxt.role === "user") break;
          if (nxt.kind === "message" && nxt.role === "assistant") {
            hasFollowingAssistant = true;
            break;
          }
        }
        if (!hasFollowingAssistant) continue;
      }
      const encoded = encodeMirrorEventToStep(ev, trajId, cascadeId, nextIdx);
      if (!encoded) continue;
      const evMs = parseIsoMs(ev.createdAt);
      toInsert.push({
        idx: nextIdx,
        stepType: encoded.stepType,
        status: encoded.status,
        meta: encoded.meta,
        payload: encoded.payload,
        isUser: encoded.stepType === 14,
        ms: evMs,
      });
      nextIdx += 1;
    }

    if (toInsert.length > 0) {
      db.exec("BEGIN IMMEDIATE;");
      try {
        for (const item of toInsert) {
          insertStmt.run(item.idx, item.stepType, item.status, item.meta, item.payload);
          if (item.isUser) {
            lastUserIdx = item.idx;
            lastUserMs = Math.max(lastUserMs, item.ms);
          }
          if (item.ms > lastModMs) lastModMs = item.ms;
        }
        db.exec("COMMIT;");
        appended = toInsert.length;
      } catch (e) {
        try { db.exec("ROLLBACK;"); } catch {}
        throw e;
      }
    }

    const finalStats = db.prepare("SELECT COUNT(*) AS cnt FROM steps").get() as { cnt: number };
    totalSteps = Number(finalStats.cnt);

    // Find true latest user_input step index if we didn't insert one just now
    if (lastUserIdx < 0) {
      const lu = db.prepare("SELECT idx FROM steps WHERE step_type = 14 ORDER BY idx DESC LIMIT 1").get() as { idx?: number } | undefined;
      if (lu && typeof lu.idx === "number") lastUserIdx = lu.idx;
    }
  } finally {
    db.close();
  }

  // Ensure annotations/<cascadeId>.pbtxt exists for newly created native conversations
  const annoPath = join(ANNO_DIR, `${cascadeId}.pbtxt`);
  if (!existsSync(annoPath)) {
    const sec = Math.floor(lastModMs / 1000);
    writeFileSync(
      annoPath,
      `title:"${escapePbtxtString(title)}"  last_user_view_time:{seconds:${sec}  nanos:0}\n`,
      "utf8",
    );
  }

  const summaryInfo: SummaryPushInfo = {
    cascadeId,
    title,
    appendedSteps: appended,
    totalSteps,
    lastModMs,
    lastUserMs,
    lastUserIdx,
    trajId,
    createdMs,
    tmetaBlob,
    onInMemoryStale: options?.onInMemoryStale,
  };

  // Update conversation_summaries.db + agyhub_summaries_proto.pb whenever new steps were written or summary row is missing
  upsertSummaryRow({ ...summaryInfo, forceWrite: appended > 0 });

  // Push updated summary directly to live LS sidebar stream via JetboxWriteSummary
  // (never calls DeleteCascadeTrajectory, so the conversation NEVER disappears from sidebar)
  if (!existed || appended > 0) {
    void scheduleLiveSummaryPush(summaryInfo);
  }

  return {
    cascadeId,
    createdNew: !existed,
    appendedSteps: appended,
    totalSteps,
  };
}
