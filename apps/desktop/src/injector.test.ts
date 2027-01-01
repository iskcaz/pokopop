import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { MockDesktopInjector, ProcessDesktopInjector } from "./injector.js";

function helperPath() {
  const dir = mkdtempSync(join(tmpdir(), "vpad-health-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "test helper");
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
    expect(await injector.listWindows()).toEqual([]);
    expect(injector.lastHealthError).toBe("ENOENT");
    expect(await injector.health()).toEqual({ helperReady: false, accessibilityGranted: null, error: "ENOENT" });

    writeFileSync(executable, `#!/bin/sh
[ "$1" = check-health ] || exit 1
echo '{"ok":true,"accessibilityGranted":false}'
`, { mode: 0o700 });
    expect(await injector.health()).toEqual({ helperReady: true, accessibilityGranted: false });
    expect(injector.lastHealthError).toBeUndefined();
  });

  it("rejects a malformed health response without exposing subprocess output", async () => {
    const executable = helperPath();
    writeFileSync(executable, `#!/bin/sh
echo '{"ok":true,"accessibilityGranted":"private output"}'
`, { mode: 0o700 });
    expect(await new ProcessDesktopInjector(executable).health()).toEqual({
      helperReady: false, accessibilityGranted: null, error: "INVALID_HEALTH_RESPONSE",
    });
  });
});
