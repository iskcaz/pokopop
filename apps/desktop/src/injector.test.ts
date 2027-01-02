import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { AppPolicy, DEFAULT_ALLOWED_BUNDLE_IDS, DesktopCore } from "./index.js";
import { MockDesktopInjector, ProcessDesktopInjector } from "./injector.js";

const childProcessMock = vi.hoisted(() => ({ spawn: vi.fn(), execFile: vi.fn() }));
vi.mock("node:child_process", async (original) => {
  const module = await original<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  // execFile has a custom promise result containing both stdout and stderr.
  childProcessMock.execFile.mockImplementation(promisify(module.execFile));
  const execFile = Object.assign(vi.fn(), { [promisify.custom]: childProcessMock.execFile });
  return { ...module, spawn: childProcessMock.spawn, execFile };
});

function nextChild(response?: unknown) {
  const stdin = Object.assign(new EventEmitter(), { end: vi.fn() });
  const stdout = Object.assign(new EventEmitter(), { setEncoding(this: EventEmitter) { return this; } });
  const child = Object.assign(new EventEmitter(), { stdout, stdin });
  childProcessMock.spawn.mockImplementationOnce(() => {
    if (response !== undefined) {
      queueMicrotask(() => {
        stdout.emit("data", JSON.stringify(response));
        child.emit("close", 0);
      });
    }
    return child;
  });
  return child;
}

function simulateWindows() {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
}

afterEach(() => {
  vi.unstubAllGlobals();
  childProcessMock.spawn.mockReset();
  childProcessMock.execFile.mockClear();
});

function helperPath() {
  const dir = mkdtempSync(join(tmpdir(), "vpad-health-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "test helper");
}

function writeHealthFixture(executable: string, accessibilityGranted: boolean | string) {
  const stdout = JSON.stringify({ ok: true, accessibilityGranted });
  if (process.platform === "win32") {
    writeFileSync(executable, "");
    childProcessMock.execFile.mockResolvedValueOnce({ stdout });
    return;
  }
  writeFileSync(executable, `#!/bin/sh
[ "$1" = check-health ] || exit 1
echo '${stdout}'
`, { mode: 0o700 });
}

describe("desktop helper diagnostics", () => {
  it("allows tests to override the mock's healthy default", async () => {
    const injector = new MockDesktopInjector();
    expect(await injector.health()).toEqual({ helperReady: true, accessibilityGranted: true });
    injector.healthState = { helperReady: false, accessibilityGranted: null };
    expect(await injector.health()).toEqual(injector.healthState);
  });

  it("records ENOENT during discovery and distinguishes a repaired helper from an accessibility grant", async () => {
    const executable = helperPath();
    const injector = new ProcessDesktopInjector(executable);
    const child = nextChild();
    const windows = injector.listWindows();
    child.emit("error", Object.assign(new Error("missing"), { code: "ENOENT" }));
    expect(await windows).toEqual([]);
    expect(injector.lastHealthError).toBe("ENOENT");
    expect(await injector.health()).toEqual({ helperReady: false, accessibilityGranted: null, error: "ENOENT" });

    writeHealthFixture(executable, false);
    expect(await injector.health()).toEqual({ helperReady: true, accessibilityGranted: false });
    expect(injector.lastHealthError).toBeUndefined();
  });

  it("rejects a malformed health response without exposing subprocess output", async () => {
    const executable = helperPath();
    writeHealthFixture(executable, "private output");
    expect(await new ProcessDesktopInjector(executable).health()).toEqual({
      helperReady: false, accessibilityGranted: null, error: "INVALID_HEALTH_RESPONSE",
    });
  });

  it("hides both the health and discovery subprocesses on Windows", async () => {
    const executable = helperPath();
    writeFileSync(executable, "", { mode: 0o600 });
    simulateWindows();
    const injector = new ProcessDesktopInjector(executable);
    childProcessMock.execFile.mockResolvedValueOnce({ stdout: '{"ok":true,"accessibilityGranted":true}' });
    expect(await injector.health()).toEqual({ helperReady: true, accessibilityGranted: true });
    expect(childProcessMock.execFile).toHaveBeenCalledWith(executable, ["check-health"], expect.objectContaining({ windowsHide: true }));
    nextChild([]);
    expect(await injector.listWindows()).toEqual([]);
    expect(childProcessMock.spawn).toHaveBeenCalledWith(executable, ["list-windows"], expect.objectContaining({ windowsHide: true }));
  });

  it("fails closed on a broken helper input pipe without echoing the error", async () => {
    const injector = new ProcessDesktopInjector("helper");
    const child = nextChild();
    const result = injector.inject({ appName: "Codex", bundleId: "win:codex.exe", pid: 12, windowTitle: "A", text: "sample", autoSubmit: false });
    child.stdin.emit("error", Object.assign(new Error("private output"), { code: "EPIPE" }));
    child.stdout.emit("data", '{"ok":true}');
    child.emit("close", 0);
    expect(await result).toEqual({ ok: false, reasonCode: "INJECT_FAILED" });
    expect(injector.lastHealthError).toBe("EPIPE");
  });

  it("requires an allow-listed Windows image, an Int32 PID and an exact nonblank title", async () => {
    simulateWindows();
    const injector = new ProcessDesktopInjector("helper.exe");
    const valid = { pid: 4242, process: "win:Codex.EXE", title: "  Codex  " };
    const spoofed = { appName: "Codex", bundleId: "win:codex.exe", windowTitles: ["Codex"], pid: 4242 };
    nextChild([
      valid,
      ...[0, 7.5, -1, "7", 0x80000000].map(pid => ({ ...valid, pid })),
      ...["", "   ", "\t", "test\0name", "x".repeat(8193)].map(title => ({ ...valid, title })),
      ...["win:unknown.exe", "win:codex.exe.bak", "win:chrome.exe", "win:../codex.exe", "codex.exe", "win:codex.exe\n", "win:worKbuddy.exe"]
        .map(process => ({ ...valid, ...spoofed, process })),
      spoofed,
      { ...spoofed, bundleId: "com.openai.codex" },
    ]);
    expect(await injector.listWindows()).toEqual([{
      appName: "Codex", bundleId: "win:codex.exe", pid: 4242, windowTitles: ["  Codex  "],
    }]);
    const target = { appName: "Codex", pid: 4242, windowTitle: "Codex" };
    const policy = new AppPolicy();
    expect(policy.isAllowed("Codex", "win:chrome.exe")).toBe(false);
    expect(policy.isAllowed("Codex", "WIN:unknown.exe")).toBe(false);
    expect(await injector.focusWindow({ ...target, bundleId: "win:chrome.exe" })).toMatchObject({ ok: false, reasonCode: "NOT_WHITELISTED" });
    expect(await injector.inject({ ...target, bundleId: "win:cmd.exe", text: "hello", autoSubmit: true })).toMatchObject({ ok: false, reasonCode: "NOT_WHITELISTED" });
    expect(await injector.sendAction({ ...target, bundleId: "win:codex.exe", pid: 0, action: "enter" })).toMatchObject({ ok: false, reasonCode: "TARGET_NOT_FOUND" });
    expect(childProcessMock.spawn).toHaveBeenCalledTimes(1);
  });

  it("keeps only validated waiting button pairs and recognized Windows UI states", async () => {
    simulateWindows();
    const pair = { approveLabel: "允许", rejectLabel: "拒绝" };
    const invalid = [
      { approveLabel: "允许" }, { ...pair, rejectLabel: " " }, { ...pair, approveLabel: "拒绝" },
      { ...pair, rejectLabel: "x".repeat(41) }, { ...pair, extra: "invalid" }, { ...pair, approveLabel: 1 },
    ];
    const states = [
      ...["idle", "busy", "waiting", "unsupported"].map(observedStatus => ({ observedStatus, pendingApproval: pair })),
      ...invalid.map(pendingApproval => ({ observedStatus: "waiting", pendingApproval })),
    ];
    nextChild(states.map((state, i) => ({ process: "win:codex.exe", pid: 100 + i, title: "A", ...state })));
    const windows = await new ProcessDesktopInjector("helper.exe").listWindows();
    expect(windows).toHaveLength(states.length);
    expect(windows.slice(0, 4).map(win => win.observedStatus)).toEqual(["idle", "busy", "waiting", undefined]);
    expect(windows.filter(win => win.pendingApproval)).toEqual([expect.objectContaining({ pid: 102, pendingApproval: pair })]);
  });

  it("routes equal titles by PID through focus, text and approvals while keeping the PID local", async () => {
    const executable = helperPath();
    writeFileSync(executable, "");
    simulateWindows();
    const injector = new ProcessDesktopInjector(executable);
    const core = new DesktopCore({ injector, desktopState: { homeDir: executable }, trustStorePath: helperPath() });
    core.trust.trust("android", { role: "admin", clientType: "android_app" });
    const pair = { approveLabel: "Allow", rejectLabel: "Deny" };
    nextChild([
      { pid: 42, process: "win:codex.exe", title: "Codex", observedStatus: "idle" },
      { pid: 43, process: "win:codex.exe", title: "Codex", observedStatus: "waiting", pendingApproval: pair },
    ]);
    childProcessMock.execFile.mockResolvedValueOnce({ stdout: '{"ok":true,"accessibilityGranted":true}' });
    const snapshot = await core.snapshot();
    const tasks = snapshot.agents.flatMap(group => group.tasks);
    expect(new Set(tasks.map(t => t.taskId)).size).toBe(2);
    const task = tasks.find(t => t.status === "waiting")!;
    expect(task).toMatchObject({ statusSource: "ax_ui", pendingApproval: pair });
    expect(task).not.toHaveProperty("pid");
    const route = { taskId: task.taskId, agentBrand: task.agentBrand };
    const target = { appName: "Codex", bundleId: "win:codex.exe", pid: 43, windowTitle: "Codex" };
    const focus = nextChild({ ok: true });
    await core.handle({ type: "task.focus", ...route }, "android");
    expect(JSON.parse(focus.stdin.end.mock.calls[0]![0])).toEqual(target);
    const text = nextChild({ ok: true });
    const send = await core.handle({
      type: "task.send", ...route, messageId: "pid-test", text: "hello", autoSubmit: true,
    }, "android");
    expect(send).toMatchObject({ type: "delivery.ack", ok: true });
    expect(JSON.parse(text.stdin.end.mock.calls[0]![0])).toEqual({ ...target, text: "hello", autoSubmit: true });
    const action = nextChild({ ok: true });
    const reply = await core.handle({
      type: "task.action", ...route, messageId: "pid-action", action: "approve",
    }, "android");
    expect(reply).toMatchObject({ type: "delivery.ack", ok: true });
    expect(JSON.parse(action.stdin.end.mock.calls[0]![0])).toEqual({ ...target, action: "approve" });
    expect(childProcessMock.spawn.mock.calls.map(([, args]) => args[0])).toEqual([
      "list-windows", "focus-window", "inject-text", "send-action",
    ]);
  });

  it("recognizes the Windows process allow-list and caps all terminal requests at insert-only by default", async () => {
    simulateWindows();
    const images = DEFAULT_ALLOWED_BUNDLE_IDS.filter(id => id.startsWith("win:"));
    nextChild(images.map((process, i) => ({ process, pid: 100 + i, title: "Example" })));
    const injector = new MockDesktopInjector();
    injector.windows = await new ProcessDesktopInjector("helper.exe").listWindows();
    expect(injector.windows.map(win => win.bundleId)).toEqual(images);
    const core = new DesktopCore({ injector, desktopState: { homeDir: helperPath() }, trustStorePath: helperPath() });
    core.trust.trust("android", { clientType: "android_app" });
    const tasks = (await core.snapshot()).agents.flatMap(group => group.tasks);
    for (const image of ["windowsterminal", "pwsh", "powershell", "cmd"]) {
      const bundleId = `win:${image}.exe`;
      const task = tasks.find(t => t.bundleId === bundleId)!;
      expect(task.autoSubmitDefault).toBe(false);
      const response = await core.handle({
        type: "task.send", taskId: task.taskId, agentBrand: "Codex", messageId: image, text: "hello", autoSubmit: true,
      }, "android");
      expect(response).toMatchObject({ type: "delivery.ack", ok: true });
      expect(injector.last).toMatchObject({ bundleId, autoSubmit: false });
    }
  });

  it("preserves the existing macOS window identifier even when a PID is present", async () => {
    const injector = new MockDesktopInjector();
    const core = new DesktopCore({ injector, desktopState: { homeDir: helperPath() }, trustStorePath: helperPath() });
    const window = { appName: "Codex", bundleId: "com.openai.codex", windowTitles: ["Codex"] };
    for (const win of [window, { ...window, pid: 42 }]) {
      injector.windows = [win];
      expect((await core.snapshot()).agents[0]?.tasks[0]?.taskId).toBe("win:com.openai.codex:6b7e70464779");
    }
  });
});
