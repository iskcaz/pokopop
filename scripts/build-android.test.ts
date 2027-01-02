import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildEnv, ensureWrapper } from "./build-android.mjs";

describe("Android build inputs", () => {
  it("restores only the lockfile-pinned Capacitor wrapper and verifies its hash", () => {
    const root = mkdtempSync(join(tmpdir(), "pokopop-gradle-wrapper-"));
    try {
      const path = ensureWrapper(root);
      const bytes = readFileSync(path);
      expect(bytes.length).toBeGreaterThan(10_000);
      expect(createHash("sha256").update(bytes).digest("hex"))
        .toBe("3b8a25775a69158b5ad2b1d17a80a88dc7b40a352a73eb27d06c612a7ce68e98");
      expect(ensureWrapper(root)).toBe(path);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("uses configured SDK and local Java 21 fallbacks without changing the caller environment", () => {
    const home = mkdtempSync(join(tmpdir(), "pokopop-build-tools-"));
    const jdk = join(home, ".local/build-tools/jdk21/Contents/Home");
    mkdirSync(jdk, { recursive: true });
    try {
      const input = { PATH: "/usr/bin" };
      const env = buildEnv(input, false, home);
      expect(env.JAVA_HOME).toBe(jdk);
      expect(env.ANDROID_HOME).toBe(join(home, ".local/build-tools/android-sdk"));
      expect(env.ANDROID_SDK_ROOT).toBe(env.ANDROID_HOME);
      expect(input).toEqual({ PATH: "/usr/bin" });
      expect(existsSync(env.JAVA_HOME!)).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("requires the complete release signing set and resolves the local keystore path", () => {
    expect(() => buildEnv({}, true)).toThrow(/POKOPOP_ANDROID_KEYSTORE/);
    const root = mkdtempSync(join(tmpdir(), "pokopop-signing-"));
    const key = join(root, "release.jks");
    writeFileSync(key, "test bytes");
    try {
      const env = buildEnv({
        POKOPOP_ANDROID_KEYSTORE: key,
        POKOPOP_ANDROID_KEYSTORE_PASSWORD: "synthetic",
        POKOPOP_ANDROID_KEY_ALIAS: "release",
        POKOPOP_ANDROID_KEY_PASSWORD: "synthetic",
      }, true, homedir());
      expect(env.POKOPOP_ANDROID_KEYSTORE).toBe(key);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
