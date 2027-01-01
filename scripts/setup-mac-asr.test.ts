import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sha256File, verifyModelHashes } from "./setup-mac-asr.mjs";

describe("SenseVoiceSmall model fingerprint", () => {
  it("accepts matching files and rejects a tampered model", async () => {
    const root = await mkdtemp(join(tmpdir(), "vpad-asr-hash-"));
    const model = join(root, "model.int8.onnx");
    const tokens = join(root, "tokens.txt");
    try {
      await writeFile(model, "synthetic model bytes");
      await writeFile(tokens, "synthetic tokens");
      const expected = {
        "model.int8.onnx": await sha256File(model),
        "tokens.txt": await sha256File(tokens),
      };
      await expect(verifyModelHashes(model, tokens, { expected })).resolves.toMatchObject({ skipped: false });
      await writeFile(model, "tampered model bytes");
      await expect(verifyModelHashes(model, tokens, { expected })).rejects.toThrow("SHA-256 校验失败");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("allows an explicit skip for a user-supplied model URL", async () => {
    const root = await mkdtemp(join(tmpdir(), "vpad-asr-skip-"));
    try {
      const model = join(root, "model.int8.onnx");
      const tokens = join(root, "tokens.txt");
      await writeFile(model, "custom model");
      await writeFile(tokens, "custom tokens");
      await expect(verifyModelHashes(model, tokens, { skip: true })).resolves.toEqual({ skipped: true });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
