import { closeSync, constants, fstatSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TaskStatus } from "@vpad/protocol";
import { BACKGROUND_WINDOW_MS, backgroundWork, parseTranscript, type TranscriptStep } from "./antigravity.js";
import type { RunningAppWindow } from "./injector.js";

export interface DesktopStateOptions {
  homeDir?: string;
  now?: number;
}

export interface LocalDesktopState {
  status: TaskStatus;
  statusSource: "local_state";
  activitySummary?: string;
}

const MAX_ACTIVITY_SUMMARY_CHARS = 54;

function cleanSummary(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  let text = raw.trim();
  if (!text) return undefined;
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed === "string") text = parsed.trim();
    } catch {
      /* keep raw string */
    }
  }
  text = text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[`*_#>]+/g, " ")
    .replace(/\r?\n[\s\S]*/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return undefined;
  return text.length > MAX_ACTIVITY_SUMMARY_CHARS
    ? `${text.slice(0, MAX_ACTIVITY_SUMMARY_CHARS - 1)}…`
    : text;
}

function friendlyToolAction(name: unknown): string | undefined {
  if (typeof name !== "string" || !name) return undefined;
  const lower = name.toLowerCase();
  if (lower.includes("exec") || lower.includes("shell") || lower.includes("command") || lower.includes("bash")) return "正在执行命令";
  if (lower.includes("patch") || lower.includes("edit") || lower.includes("write")) return "正在修改文件";
  if (lower.includes("search") || lower.includes("grep") || lower.includes("find")) return "正在检索资料";
  if (lower.includes("read") || lower.includes("view") || lower.includes("outline")) return "正在查阅代码";
  if (lower.includes("browser")) return "正在操作浏览器";
  if (lower.includes("subagent")) return "正在协同子代理";
  return "正在调用工具";
}

function withDatabase<T>(path: string, query: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return query(db);
  } finally {
    db.close();
  }
}

// Never load an entire conversation. Drop the first fragment if the read began mid-record.
function tailLines(path: string, limit = 8192): string[] {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const file = fstatSync(fd);
    if (!file.isFile()) return [];
    // The extra byte preserves the first complete record when the boundary is a newline.
    const start = Math.max(0, file.size - limit - 1);
    const buffer = Buffer.alloc(file.size - start);
    const bytes = readSync(fd, buffer, 0, buffer.length, start);
    const lines = buffer.toString("utf8", 0, bytes).split(/\r?\n/);
    if (start > 0) lines.shift();
    return lines.filter((line) => line.trim().length > 0);
  } finally {
    closeSync(fd);
  }
}

const codexBusyEvents = new Set([
  "task_started", "turn_started", "item_started", "item_completed",
  "exec_command_begin", "exec_command_end",
  "mcp_tool_call_begin", "mcp_tool_call_end",
  "web_search_begin", "web_search_end",
  "patch_apply_begin", "patch_apply_end",
  "agent_message", "agent_message_delta", "agent_reasoning_delta", "agent_reasoning",
  "exec_command_output_delta", "token_count",
]);

const codexTerminalEvents = new Set([
  "task_complete", "turn_complete", "turn_aborted", "turn_failed", "error",
]);

const codexBusyResponseItems = new Set([
  "reasoning", "custom_tool_call", "custom_tool_call_output", "function_call", "function_call_output",
]);

function extractCodexMessageText(content: unknown): string | undefined {
  if (typeof content === "string") return cleanSummary(content);
  if (!Array.isArray(content)) return undefined;
  for (const part of content) {
    if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
      const cleaned = cleanSummary((part as { text: string }).text);
      if (cleaned) return cleaned;
    }
  }
  return undefined;
}

function codexRolloutStatus(path: string, now: number): { status: TaskStatus; summary?: string } | undefined {
  let file;
  try {
    file = statSync(path);
  } catch {
    return undefined;
  }
  if (!file.isFile()) return undefined;
  const age = now - file.mtimeMs;
  const lines = tailLines(path, 64 * 1024).reverse();

  let summary: string | undefined;
  let fallbackToolSummary: string | undefined;
  for (const line of lines) {
    if (summary) break;
    try {
      const event = JSON.parse(line);
      const p = event?.payload;
      if (event?.type === "response_item" && p && typeof p === "object") {
        if (p.type === "message" && p.role === "assistant") {
          const text = extractCodexMessageText(p.content);
          if (text) summary = text;
        } else if (p.type === "reasoning" && Array.isArray(p.summary)) {
          for (const item of p.summary) {
            const text = cleanSummary((item as { text?: unknown })?.text);
            if (text) {
              summary = text;
              break;
            }
          }
        } else if ((p.type === "custom_tool_call" || p.type === "function_call") && !fallbackToolSummary) {
          fallbackToolSummary = friendlyToolAction(p.name);
        }
      } else if (event?.type === "event_msg" && p && typeof p === "object") {
        if (p.type === "task_complete" && typeof p.last_agent_message === "string") {
          summary = cleanSummary(p.last_agent_message);
        } else if (p.type === "agent_message" && typeof p.message === "string") {
          summary = cleanSummary(p.message);
        }
      }
    } catch {
      /* ignore partial JSON line */
    }
  }
  const pickedSummary = summary ?? fallbackToolSummary;

  if (age > 120_000) return { status: "idle", ...(pickedSummary ? { summary: pickedSummary } : {}) };
  let sawBusyResponse = false;
  for (const line of lines) {
    try {
      const event = JSON.parse(line);
      if (event?.type === "response_item") {
        const itemType = event.payload?.type;
        if (typeof itemType === "string" && codexBusyResponseItems.has(itemType)) {
          sawBusyResponse = true;
        }
        continue;
      }
      if (event?.type !== "event_msg") continue;
      const type = event.payload?.type;
      if (type === "approval_request" || type === "exec_approval_request") {
        return { status: "waiting", ...(pickedSummary ? { summary: pickedSummary } : {}) };
      }
      if (typeof type === "string" && codexTerminalEvents.has(type)) {
        // A newer active response_item after an earlier turn's task_complete means a new turn is underway.
        const st: TaskStatus = sawBusyResponse && age <= 90_000 ? "busy" : "idle";
        return { status: st, ...(pickedSummary ? { summary: pickedSummary } : {}) };
      }
      if (typeof type === "string" && codexBusyEvents.has(type)) {
        return { status: age <= 90_000 ? "busy" : "idle", ...(pickedSummary ? { summary: pickedSummary } : {}) };
      }
      return { status: "idle", ...(pickedSummary ? { summary: pickedSummary } : {}) };
    } catch {
      // A concurrent append may leave a partial JSON record.
    }
  }
  return { status: sawBusyResponse && age <= 90_000 ? "busy" : "idle", ...(pickedSummary ? { summary: pickedSummary } : {}) };
}

function codexStatus(home: string, now: number): { status: TaskStatus; summary?: string } | undefined {
  const rows = withDatabase(join(home, ".codex", "state_5.sqlite"), (db) => {
    const columns = new Set(db.prepare("PRAGMA table_info(threads)").all().map((column) => column.name));
    let time = "updated_at";
    if (columns.has("updated_at_ms")) {
      time = columns.has("updated_at") ? "COALESCE(updated_at_ms, updated_at * 1000)" : "updated_at_ms";
    }
    return db.prepare(`SELECT rollout_path FROM threads WHERE archived = 0 ORDER BY ${time} DESC LIMIT 5`).all() as Array<{ rollout_path?: unknown }>;
  });
  let sawValid = false;
  let best: { status: TaskStatus; summary?: string } = { status: "idle" };
  for (const row of rows) {
    if (typeof row.rollout_path !== "string" || !row.rollout_path) continue;
    const result = codexRolloutStatus(row.rollout_path, now);
    if (!result) continue;
    if (!sawValid) {
      sawValid = true;
      best = result;
    }
    if (result.status === "waiting") return result;
    if (result.status === "busy" && best.status !== "busy") best = result;
  }
  return sawValid ? best : undefined;
}

function extractAntigravitySummary(steps: TranscriptStep[]): string | undefined {
  let fallbackTool: string | undefined;
  for (const record of steps.slice().reverse()) {
    if (Array.isArray(record.tool_calls)) {
      for (const call of record.tool_calls.slice().reverse()) {
        const name = typeof call?.name === "string" ? call.name : "";
        const args = call?.args;
        if (name === "update_focus" && args?.focus) {
          const focused = cleanSummary(args.focus);
          if (focused) return focused;
        }
        if (name === "update_steps" && args?.steps) {
          let steps: unknown = args.steps;
          if (typeof steps === "string") {
            try { steps = JSON.parse(steps); } catch { /* ignore */ }
          }
          if (Array.isArray(steps)) {
            const active = steps.find((s) => s && typeof s === "object" && (s as { status?: unknown }).status === "in_progress") as { title?: unknown } | undefined;
            const title = cleanSummary(active?.title);
            if (title) return title;
          }
        }
        if (!fallbackTool && args?.toolSummary) {
          fallbackTool = cleanSummary(args.toolSummary);
        }
        if (!fallbackTool && name && name !== "update_steps" && name !== "update_focus") {
          fallbackTool = friendlyToolAction(name);
        }
      }
    }
  }
  return fallbackTool;
}

function antigravityStatus(home: string, now: number, hidden: boolean): { status: TaskStatus; summary?: string } | undefined {
  const brain = join(home, ".gemini", "antigravity", "brain");
  const logs: Array<{ id: string; path: string; mtimeMs: number }> = [];
  for (const entry of readdirSync(brain, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(brain, entry.name, ".system_generated", "logs", "transcript.jsonl");
    const file = statSync(path, { throwIfNoEntry: false });
    if (file?.isFile() && file.mtimeMs <= now + 1000) logs.push({ id: entry.name, path, mtimeMs: file.mtimeMs });
  }
  logs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const latest = logs[0];
  if (!latest) return undefined;
  const age = now - latest.mtimeMs;
  // A real parallel build spanned 380 KiB. Bound the read even on a long-lived conversation.
  const read = (path: string) => parseTranscript(tailLines(path, 512 * 1024));
  const steps = read(latest.path);
  const last = steps.at(-1);
  if (!last) return undefined;
  const work = backgroundWork(steps, now);
  if (age <= BACKGROUND_WINDOW_MS) {
    if (work.summary) return { status: "busy", summary: work.summary };
    // A child writes to its own transcript while the parent waits. Only a
    // matching child ID may revive a less recent conversation.
    for (const parent of logs.slice(1, 5)) {
      if (now - parent.mtimeMs > BACKGROUND_WINDOW_MS) break;
      const pending = backgroundWork(read(parent.path), now);
      if (pending.children.has(latest.id)) return { status: "busy", summary: pending.summary };
    }
  }
  // System reminders refresh mtime without proving any foreground activity.
  const active = hidden && !work.settled && last.type !== "SYSTEM_MESSAGE"
    && (age <= 8_000 || (age <= 60_000 && last.status === "RUNNING"));
  const summary = extractAntigravitySummary(steps);
  return { status: active ? "busy" : "idle", ...(summary ? { summary } : {}) };
}

function workBuddyStatus(home: string, now: number): { status: TaskStatus; summary?: string } | undefined {
  const row = withDatabase(join(home, ".workbuddy", "workbuddy.db"), (db) =>
    db.prepare("SELECT status, last_activity_at FROM sessions WHERE deleted_at IS NULL ORDER BY last_activity_at DESC LIMIT 1").get(),
  );
  if (!row) return undefined;
  const raw = Number(row.last_activity_at);
  const timestamp = now >= 1e11 && raw < 1e11 ? raw * 1000 : raw;
  return { status: row.status === "active" && timestamp <= now && now - timestamp <= 12_000 ? "busy" : "idle" };
}

/** Read-only fallback for hidden windows and work running outside the visible UI. */
export function detectDesktopState(
  { appName, bundleId, windowTitles, observedStatus }: Pick<RunningAppWindow, "appName" | "bundleId"> & Partial<Pick<RunningAppWindow, "windowTitles" | "observedStatus">>,
  { homeDir = homedir(), now = Date.now() }: DesktopStateOptions = {},
): LocalDesktopState | undefined {
  try {
    let result: { status: TaskStatus; summary?: string } | undefined;
    if (bundleId === "com.openai.codex" || bundleId === "win:codex.exe" || bundleId === "win:chatgpt.exe"
      || appName === "Codex" || appName === "ChatGPT") {
      result = codexStatus(homeDir, now);
    } else if (bundleId === "com.google.antigravity" || bundleId === "win:antigravity.exe") {
      result = antigravityStatus(homeDir, now, !windowTitles?.length && observedStatus === undefined);
    } else if (bundleId === "com.tencent.workbuddy.mac" || bundleId === "win:workbuddy.exe") {
      result = workBuddyStatus(homeDir, now);
    }
    return result && {
      status: result.status,
      statusSource: "local_state",
      ...(result.summary ? { activitySummary: result.summary } : {}),
    };
  } catch {
    // Unavailable, locked or incompatible local state must not break discovery or expose content.
    return undefined;
  }
}
