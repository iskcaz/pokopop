import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const helperSource = readFileSync(
  resolve(import.meta.dirname, "../mac-helper/Sources/main.swift"),
  "utf8",
);

describe("vpad-mac-helper focus & continuation safety guards", () => {
  it.runIf(process.platform === "darwin")("runs the Swift button matcher without interacting with any desktop apps", () => {
    // Exercise the production rules with opaque integer handles in place of real AX elements.
    const matcher = helperSource.slice(helperSource.indexOf("struct WindowControls {"), helperSource.indexOf("func enabledButtonLabel("));
    const cache = mkdtempSync(resolve(tmpdir(), "vpad-swift-"));
    try {
      const result = spawnSync("swift", ["-"], {
        encoding: "utf8", timeout: 15_000, env: { ...process.env, CLANG_MODULE_CACHE_PATH: cache },
        input: `
          typealias AXUIElement = Int
          ${matcher}
          func scan(_ labels: [String]) -> WindowControls {
              var controls = WindowControls()
              for (index, label) in labels.enumerated() { controls.observe(index, label: label) }
              return controls
          }
          for label in ["取消任务", "CANCEL TASK", "终止任务", "取消置顶", "取消收藏", "取消关注", "取消归档", "取消静音", "取消选择", "取消", "cancel", "停止置顶", "stopwatch"] {
              precondition(scan([label]).status == "idle")
          }
          for label in ["取消 (⌃C)", "Cancel (⌃C)", "取消 (Ctrl+C)", "停止运行", "停止回复", "Stop Generating", "Stop Streaming"] {
              precondition(scan([label]).status == "busy")
          }
          for label in ["运行", "继续", "接受", "始终允许", "Allow Once", "Run", "Accept All"] {
              precondition(scan([label, "Cancel"]).status == "idle")
              precondition(scan(["拒绝", label]).status == "waiting")
          }
          for label in ["允许", "运行命令", "继续执行", "APPROVE", "Proceed", "Run Command"] {
              precondition(scan([label]).status == "idle")
              precondition(scan(["取消置顶", label]).status == "idle")
              precondition(scan(["取消", label]).status == "waiting")
          }
          let prompt = scan(["停止", "Allow always", "Allow once", "Cancel", "Deny"])
          precondition(prompt.status == "waiting")
          precondition(prompt.pair?.approve.element == 2 && prompt.pair?.reject.element == 4)
          precondition(prompt.stop?.element == 0)
        `,
      });
      expect(result.status, result.error?.message ?? result.stderr).toBe(0);
    } finally {
      rmSync(cache, { recursive: true, force: true });
    }
  }, 20_000);

  it("only scans AX windows and pairs live enabled buttons within each non-minimized window", () => {
    expect(helperSource).not.toMatch(/CGWindowListCopyWindowInfo|CGRequestScreenCaptureAccess|SCShareableContent/);
    const scan = helperSource.slice(helperSource.indexOf("func enabledButtonLabel("), helperSource.indexOf("func approvalSummary("));
    expect(scan).toContain("kAXEnabledAttribute as String) as? Bool == true");
    expect(scan).toContain("var controls = WindowControls()");
    expect(scan).toContain("role == kAXButtonRole");
    expect(scan).toContain("role == kAXWindowRole");
    expect(helperSource).toContain("app.isHidden ? []");
    expect(helperSource).toContain("kAXMinimizedAttribute");
    expect(helperSource).not.toMatch(/\.contains\("取消"\)|\.hasPrefix\("取消"\)/);
  });

  it("rechecks prompts before AXPress, with Esc confined to the no-stop interrupt path", () => {
    const actions = helperSource.slice(helperSource.indexOf("func performControlAction("), helperSource.indexOf("func sendAction("));
    expect(actions).toContain("isForegroundVerified(app)");
    expect(actions).toContain("scanControls(win)");
    expect(actions).toContain("guard let pair = controls.pair");
    expect(actions).toContain('reasonCode: "TARGET_NOT_FOUND", detail: "no active approval prompt"');
    expect(actions).toContain("guard !secureInputActive()");
    expect(actions).toContain("CFEqual(win, current)");
    expect(actions).toContain("AXUIElementPerformAction(target.element, kAXPressAction as CFString) == .success");
    expect(actions.match(/postKey\(/g)).toHaveLength(1);
    expect(actions).toMatch(/case "interrupt":\s*guard let stop = controls.stop else \{[^]*?guard controls\.pair == nil else \{[^]*?postKey\(53\)/);
  });

  it("skips sidebar session re-clicking when already on the active session so Mac caret position is preserved", () => {
    expect(helperSource).toContain("func isAlreadyOnSession(");
    const selectIdx = helperSource.indexOf("func selectSession(");
    expect(selectIdx).toBeGreaterThan(-1);
    const selectBody = helperSource.slice(selectIdx, selectIdx + 480);
    expect(selectBody).toContain("if isAlreadyOnSession(app, sessionTitle: sessionTitle)");
  });

  it("raises an explicitly requested Gemini window before resolving its session", () => {
    const activateIdx = helperSource.indexOf("func activateTarget(");
    expect(activateIdx).toBeGreaterThan(-1);
    const activateBody = helperSource.slice(activateIdx, helperSource.indexOf("func focus(", activateIdx));
    const raiseIdx = activateBody.indexOf("raiseSpecificWindow(app, windowTitle: windowTitle)");
    const selectIdx = activateBody.indexOf("selectSession(app, sessionTitle: sessionTitle)");
    expect(raiseIdx).toBeGreaterThan(-1);
    expect(selectIdx).toBeGreaterThan(raiseIdx);
    expect(activateBody).not.toContain("requireWindow || sessionTitle == nil || sessionTitle?.isEmpty == true");
  });

  it("keeps Gemini sidebar fallback bounded when an app has no visible AX windows", () => {
    const listIdx = helperSource.indexOf("func listWindows()");
    const listEnd = helperSource.indexOf("\nfunc findApp(", listIdx);
    expect(listIdx).toBeGreaterThan(-1);
    expect(listEnd).toBeGreaterThan(listIdx);
    const listBody = helperSource.slice(listIdx, listEnd);
    expect(listBody).toContain('bundleId == "com.google.GeminiMacOS"');
    expect(listBody).toContain("!wins.isEmpty");
  });

  it("fails closed in focusComposerIfNeeded and uses end-of-composer click fallback with pointer restoration", () => {
    const focusIdx = helperSource.indexOf("func focusComposerIfNeeded(");
    expect(focusIdx).toBeGreaterThan(-1);
    const focusBody = helperSource.slice(focusIdx, focusIdx + 2400);
    // Must never lie by returning an unverified target after focus polling fails
    expect(focusBody).not.toContain("return isEditable(target, bundleId: bid) ? target : nil");
    expect(focusBody).toContain("clickInsideElementEnd(target)");
    expect(focusBody).toContain("return nil");
    expect(helperSource).toContain("CGWarpMouseCursorPosition(savedLoc)");
  });
});
