import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AudioTranscribeChunk } from "@vpad/protocol";
import { AudioChunkAssembler, createMacLocalAsr, DesktopCore, MockDesktopInjector, type LocalAsrProvider, type LocalAsrWorker } from "./index.js";

const roots: string[] = [];

function makeRoot(): string {
  const path = mkdtempSync(join(tmpdir(), "vpad-local-asr-test-"));
  roots.push(path);
  return path;
}

function makeChunk(
  requestId: string,
  seq: number,
  total: number,
  data: Buffer | string,
  mime: AudioTranscribeChunk["mime"] = "audio/mp4",
): AudioTranscribeChunk {
  return {
    type: "audio.transcribe.chunk",
    requestId,
    seq,
    total,
    mime,
    data: Buffer.isBuffer(data) ? data.toString("base64") : data,
  };
}

function prepareInstall(root: string) {
  const pythonPath = join(root, "python");
  const modelDir = join(root, "models");
  mkdirSync(modelDir, { recursive: true });
  writeFileSync(pythonPath, "python");
  writeFileSync(join(modelDir, "model.int8.onnx"), "model");
  writeFileSync(join(modelDir, "tokens.txt"), "tokens");
  return { pythonPath, modelDir };
}

function fakeProvider(available: boolean, transcribe = async () => ({ text: "识别结果", durationMs: 123 })): LocalAsrProvider {
  return {
    engineName: "test-sensevoice",
    isAvailable: () => available,
    transcribe,
    close: async () => undefined,
  };
}

afterEach(() => {
  vi.useRealTimers();
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("AudioChunkAssembler", () => {
  it("reassembles out-of-order chunks and ignores exact duplicates", () => {
    const assembler = new AudioChunkAssembler();
    const first = makeChunk("r-1", 0, 2, Buffer.from("hello "));
    const second = makeChunk("r-1", 1, 2, Buffer.from("world"));
    expect(assembler.accept("phone", second)).toEqual({ status: "pending" });
    expect(assembler.accept("phone", second)).toEqual({ status: "pending" });
    const result = assembler.accept("phone", first);
    expect(result.status).toBe("complete");
    if (result.status === "complete") {
      expect(result.audio.toString()).toBe("hello world");
      expect(result.mime).toBe("audio/mp4");
    }
  });

  it("accepts Base64 payloads split at arbitrary encoded-string offsets", () => {
    const assembler = new AudioChunkAssembler();
    const encoded = Buffer.from("unaligned Base64 cuts").toString("base64");
    const splitAt = 5;
    expect(assembler.accept("phone", makeChunk("split", 1, 2, encoded.slice(splitAt)))).toEqual({ status: "pending" });
    const result = assembler.accept("phone", makeChunk("split", 0, 2, encoded.slice(0, splitAt)));
    expect(result.status).toBe("complete");
    if (result.status === "complete") expect(result.audio.toString()).toBe("unaligned Base64 cuts");
  });

  it("rejects conflicting duplicates, invalid Base64, and data over the audio byte cap", () => {
    const assembler = new AudioChunkAssembler({ maxAudioBytes: 4 });
    expect(assembler.accept("phone", makeChunk("conflict", 0, 2, Buffer.from("a")))).toEqual({ status: "pending" });
    expect(assembler.accept("phone", makeChunk("conflict", 0, 2, Buffer.from("b")))).toEqual({ status: "error", reasonCode: "AUDIO_INVALID" });
    const invalid = assembler.accept("phone", makeChunk("invalid", 0, 1, "a==="));
    expect(invalid.status === "error" ? invalid.reasonCode : undefined).toBe("AUDIO_INVALID");
    expect(assembler.accept("phone", makeChunk("large", 0, 1, Buffer.from("12345")))).toEqual({ status: "error", reasonCode: "TOO_LARGE" });
  });

  it("limits each device to 12 requests per minute and expires incomplete buffers after 30 seconds", () => {
    vi.useFakeTimers();
    const assembler = new AudioChunkAssembler();
    for (let i = 0; i < 12; i += 1) {
      expect(assembler.accept("phone", makeChunk(`ok-${i}`, 0, 1, Buffer.from("x"))).status).toBe("complete");
    }
    expect(assembler.accept("phone", makeChunk("limited", 0, 1, Buffer.from("x")))).toEqual({ status: "error", reasonCode: "RATE_LIMITED" });

    expect(assembler.accept("other-phone", makeChunk("expires", 0, 2, Buffer.from("a")))).toEqual({ status: "pending" });
    vi.advanceTimersByTime(30_001);
    // If the stale seq 0 were retained, seq 1 would finish this request.
    expect(assembler.accept("other-phone", makeChunk("expires", 1, 2, Buffer.from("b")))).toEqual({ status: "pending" });
  });

  it("caps each device at four incomplete buffers without blocking another device", () => {
    const assembler = new AudioChunkAssembler();
    for (let i = 0; i < 4; i += 1) {
      expect(assembler.accept("phone", makeChunk(`incomplete-${i}`, 0, 2, Buffer.from("x"))).status).toBe("pending");
    }
    expect(assembler.accept("phone", makeChunk("fifth", 0, 2, Buffer.from("x")))).toEqual({ status: "error", reasonCode: "AUDIO_INVALID" });
    expect(assembler.accept("phone-2", makeChunk("other", 0, 2, Buffer.from("x"))).status).toBe("pending");
  });
});

describe("createMacLocalAsr", () => {
  it("detects installation files quickly and removes its private temporary directory after transcription", async () => {
    const root = makeRoot();
    const tempRoot = join(root, "tmp");
    mkdirSync(tempRoot);
    const paths = prepareInstall(root);
    let createdDirectory = "";
    const provider = createMacLocalAsr({
      ...paths,
      platform: "darwin",
      tempRoot,
      availabilityCacheMs: 1000,
      converter: async (inputPath, outputPath) => {
        createdDirectory = dirname(inputPath);
        expect(existsSync(inputPath)).toBe(true);
        writeFileSync(outputPath, "wav");
      },
      workerFactory: () => ({ transcribe: async (wavPath) => { expect(existsSync(wavPath)).toBe(true); return " 中文结果 "; }, close: async () => undefined }),
    });
    expect(provider.isAvailable()).toBe(true);
    const result = await provider.transcribe(Buffer.from("audio"), "audio/mp4");
    expect(result.text).toBe("中文结果");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(createdDirectory).not.toBe("");
    expect(existsSync(createdDirectory)).toBe(false);
    await provider.close();
  });

  it("restarts a crashed worker once and enforces the audio size cap", async () => {
    const root = makeRoot();
    const tempRoot = join(root, "tmp");
    mkdirSync(tempRoot);
    const paths = prepareInstall(root);
    let workerCount = 0;
    let closedCount = 0;
    const provider = createMacLocalAsr({
      ...paths,
      platform: "darwin",
      tempRoot,
      workerTimeoutMs: 10,
      converter: async (_input, output) => writeFileSync(output, "wav"),
      workerFactory: () => {
        workerCount += 1;
        const index = workerCount;
        const worker: LocalAsrWorker = {
          transcribe: () => index === 1 ? Promise.reject(new Error("worker exited")) : Promise.resolve("重启成功"),
          close: async () => { closedCount += 1; },
        };
        return worker;
      },
    });
    await expect(provider.transcribe(Buffer.alloc(512 * 1024 + 1), "audio/wav")).rejects.toThrow(/size/);
    const result = await provider.transcribe(Buffer.from("audio"), "audio/wav");
    expect(result.text).toBe("重启成功");
    expect(workerCount).toBe(2);
    expect(closedCount).toBe(1);
    await provider.close();
  });

  it("enforces a hard worker timeout without retrying and removes temporary audio", async () => {
    const root = makeRoot();
    const tempRoot = join(root, "tmp");
    mkdirSync(tempRoot);
    const paths = prepareInstall(root);
    let createdDirectory = "";
    let workerCount = 0;
    const provider = createMacLocalAsr({
      ...paths,
      platform: "darwin",
      tempRoot,
      workerTimeoutMs: 10,
      converter: async (input, output) => {
        createdDirectory = dirname(input);
        writeFileSync(output, "wav");
      },
      workerFactory: () => {
        workerCount += 1;
        return { transcribe: () => new Promise<string>(() => undefined), close: async () => undefined };
      },
    });
    await expect(provider.transcribe(Buffer.from("audio"), "audio/mp4")).rejects.toThrow(/timed out/);
    expect(workerCount).toBe(1);
    expect(existsSync(createdDirectory)).toBe(false);
    await provider.close();
  });

  it("cleans temporary audio even when conversion exceeds its ten-second guard", async () => {
    const root = makeRoot();
    const tempRoot = join(root, "tmp");
    mkdirSync(tempRoot);
    const paths = prepareInstall(root);
    let createdDirectory = "";
    const provider = createMacLocalAsr({
      ...paths,
      platform: "darwin",
      tempRoot,
      conversionTimeoutMs: 10,
      converter: async (inputPath) => {
        createdDirectory = dirname(inputPath);
        await new Promise<void>(() => undefined);
      },
      workerFactory: () => ({ transcribe: async () => "unused", close: async () => undefined }),
    });
    await expect(provider.transcribe(Buffer.from("audio"), "audio/aac")).rejects.toThrow(/timed out/);
    expect(existsSync(createdDirectory)).toBe(false);
    await provider.close();
  });
});

describe("DesktopCore local ASR integration", () => {
  it("returns UNPAIRED immediately and exposes snapshot capabilities", async () => {
    const injector = new MockDesktopInjector();
    const asr = fakeProvider(true);
    const core = new DesktopCore({ injector, localAsr: asr });
    const rejected = await core.handle(makeChunk("unpaired", 0, 1, Buffer.from("audio")), "unknown");
    expect(rejected).toEqual({ type: "audio.transcript", requestId: "unpaired", ok: false, reasonCode: "UNPAIRED" });
    const snapshot = await core.snapshot();
    expect(snapshot.capabilities).toMatchObject({ localAsr: true, localAsrEngine: "test-sensevoice" });
  });

  it("returns ASR_UNAVAILABLE and a successful transcript for trusted devices", async () => {
    const unavailable = new DesktopCore({ localAsr: fakeProvider(false) });
    unavailable.trust.trust("phone");
    expect((await unavailable.snapshot()).capabilities).toMatchObject({ localAsr: false });
    expect((await unavailable.snapshot()).capabilities).not.toHaveProperty("localAsrEngine");
    expect(await unavailable.handle(makeChunk("missing", 0, 1, Buffer.from("audio")), "phone")).toMatchObject({
      type: "audio.transcript", requestId: "missing", ok: false, reasonCode: "ASR_UNAVAILABLE",
    });

    const available = new DesktopCore({ localAsr: fakeProvider(true) });
    available.trust.trust("phone");
    expect(await available.handle(makeChunk("ready", 0, 1, Buffer.from("audio")), "phone")).toEqual({
      type: "audio.transcript", requestId: "ready", ok: true, text: "识别结果", engine: "test-sensevoice", durationMs: 123,
    });

    const failed = new DesktopCore({ localAsr: fakeProvider(true, async () => { throw new Error("sensitive transcript text"); }) });
    failed.trust.trust("phone");
    expect(await failed.handle(makeChunk("failed", 0, 1, Buffer.from("audio")), "phone")).toEqual({
      type: "audio.transcript", requestId: "failed", ok: false, reasonCode: "ASR_FAILED",
    });
  });

  it("keeps ASR outside serialChain so focus completes while inference is still pending", async () => {
    let resolveAsr!: (value: { text: string; durationMs: number }) => void;
    const asr = fakeProvider(true, () => new Promise((resolve) => { resolveAsr = resolve; }));
    const injector = new MockDesktopInjector();
    injector.windows = [{ appName: "Antigravity", bundleId: "com.google.antigravity", windowTitles: ["Editor"] }];
    const core = new DesktopCore({ injector, localAsr: asr });
    core.trust.trust("phone");
    const snapshot = await core.snapshot();
    const taskId = snapshot.agents[0]!.tasks[0]!.taskId;

    const pendingTranscript = core.handle(makeChunk("slow", 0, 1, Buffer.from("audio")), "phone");
    await Promise.resolve();
    const focusReply = await core.handle({ type: "task.focus", taskId, agentBrand: "Antigravity" }, "phone");
    expect(focusReply).toBeUndefined();
    // Focus traverses the serial queue even though the ASR promise is unresolved.
    expect(injector.lastFocus).toBeDefined();
    resolveAsr({ text: "done", durationMs: 8 });
    await expect(pendingTranscript).resolves.toMatchObject({ type: "audio.transcript", ok: true, text: "done" });
  });
});
