import { describe, expect, it } from "vitest";
import { access, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { createHookReceiver, HookStateMachine, installHook, uninstallHook } from "./hooks.js";

const execFileAsync = promisify(execFile);

const canBind = await new Promise<boolean>((resolve) => {
  const probe = createServer();
  probe.once("error", () => resolve(false));
  probe.listen(0, "127.0.0.1", () => probe.close(() => resolve(true)));
});

describe("hook state & safe install/uninstall", () => {
  it("transitions and fails open after 5s heartbeat loss", () => {
    const machine = new HookStateMachine();
    expect(machine.observe({ hook_event_name: "PreToolUse" })).toBe("busy");
    machine.heartbeat(100);
    expect(machine.shouldFailOpen(5000)).toBe(false);
    expect(machine.shouldFailOpen(5101)).toBe(true);
  });

  it("chains multi-line CRLF Codex notify with comments, preserves post-install edits on uninstall, and enforces hard timeout", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vpad-hooks-"));

    // 1. Missing Codex config.toml creates valid TOML (never JSON "{}") and removes file on uninstall
    const freshPath = join(dir, "fresh-config.toml");
    const freshRes = await installHook({ path: freshPath, kind: "codex", hookCommand: "echo vpad" });
    expect(freshRes.content.startsWith("notify = [")).toBe(true);
    expect(freshRes.content).not.toContain("{}");
    await uninstallHook(freshPath);
    await expect(access(freshPath)).rejects.toThrow();

    // 2. Multi-line CRLF notify with inline comment + trailing table
    const path = join(dir, "config.toml");
    const original1 =
      'notify = [\r\n  "/bin/sleep", # stalled original notify\r\n  "10"\r\n]\r\n\r\n[projects.demo]\r\ntrust = "high"\r\n';
    await writeFile(path, original1);
    const res1 = await installHook({ path, kind: "codex", hookCommand: "echo vpad", timeoutSec: 1 });
    expect(res1.content.indexOf("notify =")).toBeLessThan(res1.content.indexOf("[projects.demo]"));
    expect(res1.content).not.toContain('"10"'); // entire multi-line block replaced cleanly!
    const chainScript = await readFile(res1.chainScriptPath!, "utf8");
    expect(chainScript).toContain("'/bin/sleep' '10'");

    // Execute generated POSIX wrapper script on Unix hosts: even with `/bin/sleep 10` as existing notify, hard 1s cap MUST exit 0 swiftly!
    if (process.platform !== "win32") {
      const startMs = Date.now();
      await execFileAsync("/bin/sh", [res1.chainScriptPath!]);
      expect(Date.now() - startMs).toBeLessThan(3500);
    }

    // 3. Post-install user edits MUST survive uninstall (surgical removal instead of clobbering!)
    const editedAfterInstall = res1.content + 'model = "example-model"\r\n';
    await writeFile(path, editedAfterInstall);
    await uninstallHook(path);
    const restoredWithEdits = await readFile(path, "utf8");
    expect(restoredWithEdits).toContain('model = "example-model"');
    expect(restoredWithEdits).toContain('"/bin/sleep"');
    expect(restoredWithEdits).not.toContain(".vpad-codex-notify.sh");
  });

  it("installs Claude hook idempotently with 5s timeout and preserves post-install edits on uninstall", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vpad-hooks-"));
    const path = join(dir, "settings.json");
    const original =
      JSON.stringify({ env: { KEEP: "yes" }, hooks: { Stop: [{ hooks: [{ type: "command", command: "old" }] }] } }, null, 2) +
      "\n";
    await writeFile(path, original);
    await installHook({ path, kind: "claude", hookCommand: "vpad-hook" });
    await installHook({ path, kind: "claude", hookCommand: "vpad-hook" });
    const merged = JSON.parse(await readFile(path, "utf8")) as { env: Record<string, string>; hooks: { Stop: unknown[] } };
    expect(merged.env.KEEP).toBe("yes");
    expect(merged.hooks.Stop).toHaveLength(2);

    // User adds a new env var while hook is installed -> uninstall must keep BOTH KEEP and USER_NEW!
    merged.env.USER_NEW = "preserved";
    await writeFile(path, JSON.stringify(merged, null, 2) + "\n");
    await uninstallHook(path);
    const after = JSON.parse(await readFile(path, "utf8")) as { env: Record<string, string>; hooks: { Stop: unknown[] } };
    expect(after.env.KEEP).toBe("yes");
    expect(after.env.USER_NEW).toBe("preserved");
    expect(after.hooks.Stop).toHaveLength(1);
  });

  it.skipIf(!canBind)("receiver enforces hard execution deadline and fails open on stalled request", async () => {
    const machine = new HookStateMachine();
    machine.heartbeat(Date.now());
    const receiver = await createHookReceiver(machine, "tok-1", 0, 120);
    const { request } = await import("node:http");

    const responseText = await new Promise<string>((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port: receiver.port,
          method: "POST",
          headers: { authorization: "Bearer tok-1" },
        },
        (res) => {
          let out = "";
          res.on("data", (c) => (out += c.toString("utf8")));
          res.on("end", () => resolve(out));
        },
      );
      req.on("error", reject);
      req.write('{"partial":');
    });

    const parsed = JSON.parse(responseText) as { allow: boolean; failOpen: boolean };
    expect(parsed.allow).toBe(true);
    expect(parsed.failOpen).toBe(true);
    await receiver.close();
  });
});
