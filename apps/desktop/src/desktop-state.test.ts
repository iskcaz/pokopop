import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectDesktopState } from "./desktop-state.js";

const now = 1_800_000_000_000;
const codex = { bundleId: "com.openai.codex", appName: "Desktop" };
const antigravity = { bundleId: "com.google.antigravity", appName: "Antigravity" };
const workBuddy = { bundleId: "com.tencent.workbuddy.mac", appName: "WorkBuddy" };
let homeDir: string;

function probe(app: typeof codex) {
  return detectDesktopState(app, { homeDir, now });
}

function withFixtureDb(path: string, setup: (db: DatabaseSync) => void) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    setup(db);
  } finally {
    db.close();
  }
}

function writeLog(path: string, text: string, ageMs: number) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  const updated = new Date(now - ageMs);
  utimesSync(path, updated, updated);
}

function setupCodex(time = "updated_at_ms") {
  const path = join(homeDir, ".codex", "sessions", "test.jsonl");
  withFixtureDb(join(homeDir, ".codex", "state_5.sqlite"), (db) => {
    db.exec(`CREATE TABLE threads (archived INTEGER, ${time} INTEGER, rollout_path TEXT)`);
    const insert = db.prepare("INSERT INTO threads VALUES (?, ?, ?)");
    insert.run(0, 1, "missing");
    insert.run(0, 2, path);
    insert.run(1, 3, "missing");
  });
  return path;
}

function event(type: string) {
  return JSON.stringify({ type: "event_msg", payload: { type } });
}

describe("desktop local state", () => {
  beforeEach(() => { homeDir = mkdtempSync(join(tmpdir(), "vpad-state-")); });
  afterEach(() => rmSync(homeDir, { recursive: true, force: true }));

  it("uses the newest non-archived Codex rollout and only its last event_msg", () => {
    const path = setupCodex();
    expect(probe(codex)).toBeUndefined();
    for (const type of ["task_started", "item_started", "exec_command_begin"]) {
      writeLog(path, ["x".repeat(9000), event(type), '{"type":"other"}', '{"type":'].join("\n"), 90_000);
      expect(probe(codex)).toEqual({ status: "busy", statusSource: "local_state" });
    }
    writeLog(path, event("task_started"), 91_000);
    expect(probe(codex)?.status).toBe("idle");
    for (const type of ["task_complete", "turn_aborted", "unrecognized"]) {
      writeLog(path, [event("task_started"), event(type)].join("\r\n"), 0);
      expect(probe(codex)?.status).toBe("idle");
    }
    writeLog(path, event("task_started") + "\n" + "x".repeat(66_000), 0);
    expect(probe(codex)?.status).toBe("idle");
  });

  it("keeps Codex busy through mid-turn item_completed, token_count, reasoning, and finished subagents", () => {
    const parent = join(homeDir, ".codex", "sessions", "parent.jsonl");
    const sub = join(homeDir, ".codex", "sessions", "subagent.jsonl");
    withFixtureDb(join(homeDir, ".codex", "state_5.sqlite"), (db) => {
      db.exec("CREATE TABLE threads (archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT)");
      const insert = db.prepare("INSERT INTO threads VALUES (?, ?, ?)");
      insert.run(0, now - 4000, parent);
      insert.run(0, now - 1000, sub);
    });
    writeLog(
      parent,
      [
        event("task_started"),
        event("token_count"),
        event("item_completed"),
        JSON.stringify({
          type: "response_item",
          payload: { type: "reasoning", summary: [{ type: "summary_text", text: "**检查三套收音对比图**" }] },
        }),
      ].join("\n"),
      4_000,
    );
    writeLog(sub, [event("task_started"), event("task_complete")].join("\n"), 1_000);
    expect(probe(codex)).toEqual({
      status: "busy",
      statusSource: "local_state",
      activitySummary: "检查三套收音对比图",
    });
    writeLog(parent, [event("task_started"), event("item_completed"), event("task_complete")].join("\n"), 1_000);
    expect(probe(codex)).toEqual({ status: "idle", statusSource: "local_state" });
  });

  it("extracts concise live activity summaries from Antigravity update_focus and toolSummary entries", () => {
    const transcript = join(homeDir, ".gemini", "antigravity", "brain", "conv1", ".system_generated", "logs", "transcript.jsonl");
    writeLog(
      transcript,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "RUNNING",
        tool_calls: [{ name: "update_focus", args: { focus: '"排查顶栏安全区偏移并补齐实时摘要"' } }],
      }) + "\n",
      2_000,
    );
    expect(probe(antigravity)).toEqual({
      status: "busy",
      statusSource: "local_state",
      activitySummary: "排查顶栏安全区偏移并补齐实时摘要",
    });
  });

  describe("Antigravity delegated work", () => {
    const path = (id = "parent") => join(homeDir, ".gemini/antigravity/brain", id, ".system_generated/logs/transcript.jsonl");
    const planner = (...tool_calls: object[]) => ({ type: "PLANNER_RESPONSE", status: "DONE", tool_calls });
    const result = (content: string, status = "DONE") => ({
      type: "GENERIC", status, created_at: new Date(now - 12 * 60_000).toISOString(),
      content: "Created At: 2026-12-31T12:36:22+08:00\n" + content,
    });
    const start = (n: number) => result(`Tool is running as a background task with task id: parent/task-${n}\nTask Description: private input`, "RUNNING");
    const system = (sender: string, content: string) => ({
      type: "SYSTEM_MESSAGE", status: "DONE",
      content: `System preamble\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-31T04:39:40Z sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${content}\n</SYSTEM_MESSAGE>`,
    });
    const finish = (n: number, outcome = "finished") => system(`parent/task-${n}`, `Task id "parent/task-${n}" ${outcome} with result:\nprivate output`);
    const worker = { name: "run_command", args: { CommandLine: '"/bin/background-command private input"', toolSummary: "private label" } };
    const invoke = { name: "invoke_subagent", args: { Prompt: "private prompt" } };
    const child = result('Completed At: now\nCreated the following subagent:\n{\n  "conversationId":  "child",\n  "workspaceUris": []\n}');
    const run = [planner(worker), start(1), planner()];
    const delegated = [planner(invoke), child, planner()];
    function state(records: object[], age = 0) {
      writeLog(path(), records.map(r => JSON.stringify(r)).join("\n") + '\n{"type":', age);
      return probe(antigravity);
    }

    it("never copies a short planner reply into the activity summary", () => {
      const reply = { ...planner(), content: "repeated private prompt" };
      expect(state([reply])).toEqual({ status: "idle", statusSource: "local_state" });
      expect(state([{ ...reply, status: "RUNNING" }])).toEqual({ status: "busy", statusSource: "local_state" });
      const tool = planner({ name: "read_file", args: { toolSummary: "检查配置" } });
      expect(state([tool, reply])?.activitySummary).toBe("检查配置");
    });

    it.each([
      ["command", worker, start(1)],
      ["subagent", invoke, child],
      ["follow-up", { name: "send_message" }, result('Message sent to "child".')],
    ] as const)("does not revive an undated %s when a reminder updates the transcript", (_, call, record) => {
      const reminder = system("system", "Scheduled reminder");
      for (const created_at of [undefined, "invalid", new Date(now - 31 * 60_000).toISOString()]) {
        const launch = [planner(call), { ...record, created_at }];
        expect(state(launch, 31 * 60_000)?.status).toBe("idle");
        expect(state(launch)?.status).toBe("idle");
        expect(state([...launch, reminder])?.status).toBe("idle");
        expect(state([...launch, planner(), reminder], 15_000)?.status).toBe("idle");
      }
    });

    it("does not revive an undated parent delegation through a newer child transcript", () => {
      writeLog(path("child"), JSON.stringify(planner()), 1_000);
      expect(state([planner(invoke), { ...child, created_at: undefined }, planner()], 2_000)?.status).toBe("idle");
    });

    it("does not treat a reminder after mixed tool results as fresh foreground activity", () => {
      const batch = planner(worker, { name: "read_file" });
      const tail = [result("file read"), system("system", "Scheduled reminder")];
      expect(state([batch, { ...start(1), created_at: undefined }, ...tail])?.status).toBe("idle");
      expect(state([batch, start(1), ...tail])?.status).toBe("busy");
    });

    it("keeps an undated command settled across an unrelated orphan log entry", () => {
      const launch = [planner(worker), { ...start(1), created_at: undefined }, planner()];
      expect(state([...launch, result("Scheduled reminder")])?.status).toBe("idle");
    });

    it.each(["finished", "was canceled"])("waits beyond planner DONE, releases immediately on %s", outcome => {
      expect(state([...run, system("parent/task-1", "Background command is still running after 600s: private input")], 700_000))
        .toEqual({ status: "busy", statusSource: "local_state", activitySummary: "等待后台任务：执行命令" });
      expect(state([...run, finish(1, outcome)])?.status).toBe("idle");
    });

    it("matches concurrent results in order, but callbacks by exact ID and only in system messages", () => {
      const mixed = [
        planner({ name: "read_file" }, worker, { name: "run_command", args: { IsDaemon: "true" } }, { name: "run_command" }),
        result("error", "ERROR"), start(1), start(2), start(11),
        planner({ name: "read_file" }), result('Task id "parent/task-1" finished with result:\n' + "x".repeat(390_000)),
        system("parent/task-11", 'Task id "parent/task-11" finished with result:\nTask id "parent/task-1" finished with result:'),
        planner(),
      ];
      expect(state(mixed, 120_000)).toMatchObject({ status: "busy", activitySummary: "等待后台任务：执行命令" });
      expect(state([...mixed, finish(1)])?.status).toBe("idle");
    });

    it("ignores daemons, schedules and orphan results even inside the activity grace period", () => {
      for (const call of [{ name: "schedule" }, ...[true, "true"].map(IsDaemon => ({ name: "run_command", args: { IsDaemon } }))]) {
        expect(state([planner(call), start(1)])?.status).toBe("idle");
        expect(state([planner(call), start(1), planner()])?.status).toBe("idle");
      }
      expect(state([start(2)])?.status).toBe("idle");
    });

    it("tracks the parent despite newer child activity, ignores browser evidence, and closes on a matching reply", () => {
      const waiting = [...delegated, system("system", "[browser_evidence subagent=child]"), system("other", "COMPLETED / TASK_COMPLETED")];
      writeLog(path("child"), JSON.stringify(planner()), 20_000);
      expect(state(waiting, 180_000)).toEqual({ status: "busy", statusSource: "local_state", activitySummary: "等待子代理：1 位" });
      const replied = [...waiting, system("child", "private report")];
      expect(state(replied)?.status).toBe("idle");
      const next = [...replied, planner({ name: "send_message" }), result('Message sent to "child".'), planner()];
      expect(state(next, 15_000)?.status).toBe("busy");
      expect(state([...next, system("child", "COMPLETED / TASK_COMPLETED")])?.status).toBe("idle");
    });

    it("clears all outstanding work on restart or new user input, not on another job's callback", () => {
      const both = [...run, ...delegated];
      expect(state(both)?.activitySummary).toBe("等待后台任务：执行命令 · 等待子代理：1 位");
      expect(state([...both, finish(1)])?.activitySummary).toBe("等待子代理：1 位");
      for (const reset of [
        system("system", "[Notice] All your subagents and background tasks have been stopped due to server restart."),
        { type: "USER_INPUT", content: "new request" },
      ]) expect(state([...both, reset])?.status).toBe("idle");
    });

    it("expires individual jobs without letting fresh unrelated writes or old conversations revive them", () => {
      const stale = 31 * 60_000;
      expect(state([...run, ...delegated], stale)?.status).toBe("idle");
      expect(state([planner(worker), { ...start(1), created_at: new Date(now - stale).toISOString() }, planner()])?.status).toBe("idle");
      writeLog(path("other"), JSON.stringify(planner()), 1_000);
      expect(state([...run, ...delegated], 75_000)?.status).toBe("idle");
    });
  });

  it("bounds approval age, supports Codex name aliases and older timestamp columns", () => {
    const path = setupCodex("updated_at");
    for (const type of ["approval_request", "exec_approval_request"]) {
      writeLog(path, [event("task_started"), event(type)].join("\n"), 120_000);
      for (const appName of ["Codex", "ChatGPT"]) {
        expect(probe({ appName, bundleId: "" })).toEqual({ status: "waiting", statusSource: "local_state" });
      }
      writeLog(path, event(type), 121_000);
      expect(probe(codex)?.status).toBe("idle");
    }
  });

  it("uses the Windows image identity even when the display name is generic", () => {
    writeLog(setupCodex(), event("approval_request"), 120_000);
    for (const bundleId of ["win:codex.exe", "win:chatgpt.exe"]) {
      expect(probe({ appName: "Desktop", bundleId })).toEqual({ status: "waiting", statusSource: "local_state" });
    }
    expect(probe({ appName: "Desktop", bundleId: "win:other.exe" })).toBeUndefined();
  });

  it("falls back to seconds on mixed Codex schemas and preserves a complete event at the tail boundary", () => {
    const path = join(homeDir, "test.jsonl");
    withFixtureDb(join(homeDir, ".codex", "state_5.sqlite"), (db) => {
      db.exec("CREATE TABLE threads (archived INTEGER, updated_at INTEGER, updated_at_ms INTEGER, rollout_path TEXT)");
      const insert = db.prepare("INSERT INTO threads VALUES (0, ?, ?, ?)");
      insert.run(1, 1001, "missing");
      insert.run(2, null, path);
    });
    const line = event("approval_request");
    writeLog(path, "{}\n" + line.padEnd(8192), 1_000);
    expect(probe(codex)?.status).toBe("waiting");
  });

  it("uses only the most recent Antigravity transcript, including the short activity window after DONE", () => {
    const transcript = (id: string) => join(homeDir, ".gemini", "antigravity", "brain", id, ".system_generated", "logs", "transcript.jsonl");
    const path = transcript("a");
    writeLog(transcript("b"), '{"status":"RUNNING"}', 20_000);
    writeLog(path, '{"status":"DONE"}\n', 8_000);
    expect(probe(antigravity)).toEqual({ status: "busy", statusSource: "local_state" });
    expect(probe({ appName: "Desktop", bundleId: "win:antigravity.exe" })).toEqual(probe(antigravity));
    writeLog(path, '{"status":"RUNNING"}\n{"status":"DONE"}\n', 9_000);
    expect(probe(antigravity)?.status).toBe("idle");
    writeLog(path, '{"status":"DONE"}', 80_000);
    writeLog(transcript("b"), '{"status":"RUNNING"}', 60_000);
    expect(probe(antigravity)?.status).toBe("busy");
    writeLog(transcript("b"), '{"status":"RUNNING"}', 61_000);
    expect(probe(antigravity)?.status).toBe("idle");
    writeLog(path, "{}", 9_000);
    expect(probe(antigravity)?.status).toBe("idle");
    writeLog(path, "{", 9_000);
    expect(probe(antigravity)).toBeUndefined();
  });

  it("considers only the latest non-deleted WorkBuddy session and returns no state while locked", () => {
    withFixtureDb(join(homeDir, ".workbuddy", "workbuddy.db"), (db) => {
      db.exec("CREATE TABLE sessions (status TEXT, last_activity_at INTEGER, deleted_at INTEGER)");
      const insert = db.prepare("INSERT INTO sessions VALUES (?, ?, ?)");
      insert.run("active", now, now);
      insert.run("active", now - 13_000, null);
      expect(probe(workBuddy)).toEqual({ status: "idle", statusSource: "local_state" });
      insert.run("active", now - 12_000, null);
      expect(probe(workBuddy)?.status).toBe("busy");
      expect(probe({ appName: "Desktop", bundleId: "win:workbuddy.exe" })).toEqual(probe(workBuddy));
      insert.run("archived", now - 1000, null);
      expect(probe(workBuddy)?.status).toBe("idle");
      db.exec("BEGIN EXCLUSIVE");
      expect(probe(workBuddy)).toBeUndefined();
      db.exec("ROLLBACK");
      expect(probe(workBuddy)?.status).toBe("idle");
      db.exec("DELETE FROM sessions");
      insert.run("active", now / 1000 - 12, null);
      expect(probe(workBuddy)?.status).toBe("busy");
    });
  });

  it("degrades without creating files when the state is missing or incompatible", () => {
    for (const app of [codex, antigravity, workBuddy, { appName: "Claude", bundleId: "" }]) {
      expect(probe(app)).toBeUndefined();
    }
    expect(existsSync(join(homeDir, ".codex"))).toBe(false);
    mkdirSync(join(homeDir, ".workbuddy"));
    expect(probe(workBuddy)).toBeUndefined();
    expect(existsSync(join(homeDir, ".workbuddy", "workbuddy.db"))).toBe(false);
    withFixtureDb(join(homeDir, ".codex", "state_5.sqlite"), (db) => db.exec("CREATE TABLE threads (id TEXT)"));
    expect(probe(codex)).toBeUndefined();
  });
});
