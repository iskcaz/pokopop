import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Readable, Writable } from "node:stream";
import type { AudioTranscribeChunk } from "@vpad/protocol";

export interface LocalAsrProvider {
  isAvailable(): boolean;
  readonly engineName: string;
  transcribe(audio: Buffer, mime: string): Promise<{ text: string; durationMs: number }>;
  close(): Promise<void>;
}

export interface LocalAsrWorker {
  transcribe(wavPath: string): Promise<string>;
  close(): Promise<void>;
}

export type LocalAsrConverter = (inputPath: string, outputPath: string, mime: string) => Promise<void>;

export interface CreateMacLocalAsrOptions {
  pythonPath?: string;
  modelDir?: string;
  workerPath?: string;
  tempRoot?: string;
  platform?: NodeJS.Platform;
  converter?: LocalAsrConverter;
  workerFactory?: () => LocalAsrWorker;
  availabilityCacheMs?: number;
  conversionTimeoutMs?: number;
  workerTimeoutMs?: number;
  now?: () => number;
}

const MAX_AUDIO_BYTES = 512 * 1024;
const DEFAULT_CONVERSION_TIMEOUT_MS = 10_000;
const DEFAULT_WORKER_TIMEOUT_MS = 15_000;
const ENGINE_NAME = "sherpa-onnx SenseVoiceSmall int8";
const ASSEMBLER_MAX_AUDIO_BYTES = 512 * 1024;

export type AudioChunkAssemblyResult =
  | { status: "pending" }
  | { status: "complete"; audio: Buffer; mime: AudioTranscribeChunk["mime"] }
  | { status: "error"; reasonCode: "AUDIO_INVALID" | "RATE_LIMITED" | "TOO_LARGE" };

export interface AudioChunkAssemblerOptions {
  maxAudioBytes?: number;
  maxIncompletePerDevice?: number;
  maxRequestsPerMinute?: number;
  expiresAfterMs?: number;
  now?: () => number;
}

interface AudioAssembly {
  deviceId: string;
  requestId: string;
  total: number;
  mime: AudioTranscribeChunk["mime"];
  chunks: Map<number, string>;
  encodedLength: number;
  timer: ReturnType<typeof setTimeout>;
}

/** Bounded, per-device assembly for out-of-order encrypted audio frames. */
export class AudioChunkAssembler {
  private readonly assemblies = new Map<string, AudioAssembly>();
  private readonly requestTimes = new Map<string, number[]>();
  private readonly maxAudioBytes: number;
  private readonly maxIncompletePerDevice: number;
  private readonly maxRequestsPerMinute: number;
  private readonly expiresAfterMs: number;
  private readonly now: () => number;

  constructor(options: AudioChunkAssemblerOptions = {}) {
    this.maxAudioBytes = options.maxAudioBytes ?? ASSEMBLER_MAX_AUDIO_BYTES;
    this.maxIncompletePerDevice = options.maxIncompletePerDevice ?? 4;
    this.maxRequestsPerMinute = options.maxRequestsPerMinute ?? 12;
    this.expiresAfterMs = options.expiresAfterMs ?? 30_000;
    this.now = options.now ?? Date.now;
  }

  private assemblyKey(deviceId: string, requestId: string): string {
    return JSON.stringify([deviceId, requestId]);
  }

  private remove(key: string): void {
    const assembly = this.assemblies.get(key);
    if (!assembly) return;
    clearTimeout(assembly.timer);
    this.assemblies.delete(key);
  }

  private decodeBase64(encoded: string): Buffer | undefined {
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return undefined;
    let canonical = encoded;
    if (!encoded.includes("=")) {
      if (encoded.length % 4 === 1) return undefined;
      canonical = encoded.padEnd(encoded.length + ((4 - (encoded.length % 4)) % 4), "=");
    }
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(canonical)) return undefined;
    const decoded = Buffer.from(canonical, "base64");
    if (!decoded.length || decoded.toString("base64") !== canonical) return undefined;
    return decoded;
  }

  accept(deviceId: string, chunk: AudioTranscribeChunk): AudioChunkAssemblyResult {
    const key = this.assemblyKey(deviceId, chunk.requestId);
    const existing = this.assemblies.get(key);
    if (!deviceId || chunk.total < 1 || chunk.total > 16 || chunk.seq < 0 || chunk.seq >= chunk.total) {
      this.remove(key);
      return { status: "error", reasonCode: "AUDIO_INVALID" };
    }

    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(chunk.data)) {
      this.remove(key);
      return { status: "error", reasonCode: "AUDIO_INVALID" };
    }
    const maxEncodedLength = Math.ceil((this.maxAudioBytes * 4) / 3) + 64;
    const projectedLength = (existing?.encodedLength ?? 0) + (existing?.chunks.has(chunk.seq) ? 0 : chunk.data.length);
    if (projectedLength > maxEncodedLength) {
      this.remove(key);
      return { status: "error", reasonCode: "TOO_LARGE" };
    }

    let assembly = existing;
    if (assembly && (assembly.total !== chunk.total || assembly.mime !== chunk.mime)) {
      this.remove(key);
      return { status: "error", reasonCode: "AUDIO_INVALID" };
    }
    if (!assembly) {
      const prior = this.requestTimes.get(deviceId) ?? [];
      const live = prior.filter((startedAt) => this.now() - startedAt < 60_000);
      if (live.length >= this.maxRequestsPerMinute) {
        this.requestTimes.set(deviceId, live);
        return { status: "error", reasonCode: "RATE_LIMITED" };
      }
      let incomplete = 0;
      for (const entry of this.assemblies.values()) if (entry.deviceId === deviceId) incomplete += 1;
      if (incomplete >= this.maxIncompletePerDevice) return { status: "error", reasonCode: "AUDIO_INVALID" };
      live.push(this.now());
      this.requestTimes.set(deviceId, live);
      const timer = setTimeout(() => this.remove(key), this.expiresAfterMs);
      timer.unref?.();
      assembly = {
        deviceId,
        requestId: chunk.requestId,
        total: chunk.total,
        mime: chunk.mime,
        chunks: new Map(),
        encodedLength: 0,
        timer,
      };
      this.assemblies.set(key, assembly);
    }

    const previous = assembly.chunks.get(chunk.seq);
    if (previous) {
      if (previous !== chunk.data) {
        this.remove(key);
        return { status: "error", reasonCode: "AUDIO_INVALID" };
      }
      return assembly.chunks.size === assembly.total ? this.complete(key, assembly) : { status: "pending" };
    }
    assembly.chunks.set(chunk.seq, chunk.data);
    assembly.encodedLength += chunk.data.length;
    if (assembly.chunks.size !== assembly.total) return { status: "pending" };
    return this.complete(key, assembly);
  }

  private complete(key: string, assembly: AudioAssembly): AudioChunkAssemblyResult {
    const encodedParts: string[] = [];
    for (let seq = 0; seq < assembly.total; seq += 1) {
      const part = assembly.chunks.get(seq);
      if (!part) return { status: "pending" };
      encodedParts.push(part);
    }
    this.remove(key);
    const encoded = encodedParts.join("");
    const joined = this.decodeBase64(encoded);
    if (joined) {
      if (joined.byteLength > this.maxAudioBytes) return { status: "error", reasonCode: "TOO_LARGE" };
      return { status: "complete", audio: joined, mime: assembly.mime };
    }
    const separatelyEncoded = encodedParts.map((part) => this.decodeBase64(part));
    if (separatelyEncoded.some((part) => !part)) return { status: "error", reasonCode: "AUDIO_INVALID" };
    const audio = Buffer.concat(separatelyEncoded as Buffer[]);
    if (audio.byteLength > this.maxAudioBytes) return { status: "error", reasonCode: "TOO_LARGE" };
    return { status: "complete", audio, mime: assembly.mime };
  }

  clear(): void {
    for (const key of this.assemblies.keys()) this.remove(key);
    this.requestTimes.clear();
  }
}

class WorkerResponseError extends Error {}
class WorkerTimeoutError extends Error {}

function moduleWorkerPath(): string {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(moduleDir, "asr-worker.py"), resolve(moduleDir, "../src/asr-worker.py")];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]!;
}

function runAfconvert(inputPath: string, outputPath: string, timeoutMs: number): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("/usr/bin/afconvert", ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", inputPath, outputPath], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) rejectPromise(error);
      else resolvePromise();
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error("Audio conversion timed out"));
    }, timeoutMs);
    timer.unref?.();
    child.once("error", () => finish(new Error("Audio conversion failed")));
    child.once("close", (code) => {
      if (code === 0) finish();
      else finish(new Error("Audio conversion failed"));
    });
  });
}

class PythonAsrWorker implements LocalAsrWorker {
  private child: ChildProcessByStdio<Writable, Readable, null> | undefined;
  private stdoutBuffer = "";
  private pending:
    | { id: string; resolve: (text: string) => void; reject: (error: Error) => void }
    | undefined;
  private closed = false;

  constructor(
    private readonly pythonPath: string,
    private readonly workerPath: string,
    private readonly modelPath: string,
    private readonly tokensPath: string,
  ) {}

  private ensureChild(): ChildProcessByStdio<Writable, Readable, null> {
    if (this.closed) throw new Error("ASR worker is closed");
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) return this.child;
    const child = spawn(this.pythonPath, [this.workerPath, "--model", this.modelPath, "--tokens", this.tokensPath], {
      stdio: ["pipe", "pipe", "ignore"],
      env: { ...process.env, VPAD_ASR_MODEL: this.modelPath, VPAD_ASR_TOKENS: this.tokensPath },
    });
    this.child = child;
    this.stdoutBuffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    child.once("error", () => this.failPending(new Error("ASR worker failed")));
    child.once("close", () => {
      if (this.child === child) this.child = undefined;
      this.failPending(new Error("ASR worker stopped"));
    });
    return child;
  }

  private onStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    if (this.stdoutBuffer.length > 1_000_000) {
      this.failPending(new Error("ASR worker response was too large"));
      this.child?.kill("SIGKILL");
      return;
    }
    while (true) {
      const newline = this.stdoutBuffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.stdoutBuffer.slice(0, newline);
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      const pending = this.pending;
      if (!pending) continue;
      try {
        const response = JSON.parse(line) as { id?: unknown; ok?: unknown; text?: unknown };
        if (response.id !== pending.id) continue;
        this.pending = undefined;
        if (response.ok === true && typeof response.text === "string") pending.resolve(response.text);
        else pending.reject(new WorkerResponseError("ASR worker request failed"));
      } catch {
        this.failPending(new Error("ASR worker response was invalid"));
      }
    }
  }

  private failPending(error: Error): void {
    const pending = this.pending;
    if (!pending) return;
    this.pending = undefined;
    pending.reject(error);
  }

  async transcribe(wavPath: string): Promise<string> {
    const child = this.ensureChild();
    if (this.pending) throw new Error("ASR worker request is already active");
    const id = randomUUID();
    return new Promise<string>((resolvePromise, rejectPromise) => {
      this.pending = { id, resolve: resolvePromise, reject: rejectPromise };
      child.stdin.write(`${JSON.stringify({ id, wavPath })}\n`, "utf8", (error) => {
        if (error) this.failPending(new Error("ASR worker request failed"));
      });
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    const child = this.child;
    this.child = undefined;
    this.failPending(new Error("ASR worker closed"));
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolvePromise) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolvePromise();
      }, 500);
      timer.unref?.();
      child.once("close", () => {
        clearTimeout(timer);
        resolvePromise();
      });
      child.stdin.end();
    });
  }
}

export function createMacLocalAsr(options: CreateMacLocalAsrOptions = {}): LocalAsrProvider {
  const configDir = join(homedir(), ".config", "vpad");
  const pythonPath = options.pythonPath ?? process.env.VPAD_ASR_PYTHON ?? join(configDir, "asr-venv", "bin", "python");
  const modelDir = options.modelDir ?? process.env.VPAD_ASR_MODEL_DIR ?? join(configDir, "models", "sense-voice-int8");
  const modelPath = join(modelDir, "model.int8.onnx");
  const tokensPath = join(modelDir, "tokens.txt");
  const workerPath = options.workerPath ?? moduleWorkerPath();
  const platform = options.platform ?? process.platform;
  const availabilityCacheMs = options.availabilityCacheMs ?? 1000;
  const conversionTimeoutMs = options.conversionTimeoutMs ?? DEFAULT_CONVERSION_TIMEOUT_MS;
  const workerTimeoutMs = options.workerTimeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  let availableAt = Number.NEGATIVE_INFINITY;
  let availableValue = false;
  let worker: LocalAsrWorker | undefined;
  let transcribeChain: Promise<unknown> = Promise.resolve();
  let closed = false;

  const isAvailable = () => {
    if (now() - availableAt < availabilityCacheMs) return availableValue;
    availableAt = now();
    try {
      availableValue = [pythonPath, modelPath, tokensPath].every((path) => {
        const stat = statSync(path);
        return stat.isFile();
      });
    } catch {
      availableValue = false;
    }
    return availableValue;
  };

  const makeWorker = () =>
    options.workerFactory?.() ?? new PythonAsrWorker(pythonPath, workerPath, modelPath, tokensPath);

  const runConversion: LocalAsrConverter = async (inputPath, outputPath, mime) => {
    if (options.converter) return options.converter(inputPath, outputPath, mime);
    if (platform !== "darwin") throw new Error("Local ASR audio conversion is available on macOS only");
    await runAfconvert(inputPath, outputPath, conversionTimeoutMs);
  };

  const withTimeout = async <T>(promise: Promise<T>, ms: number, label: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<T>((_resolvePromise, rejectPromise) => {
          timer = setTimeout(() => rejectPromise(label === "ASR worker" ? new WorkerTimeoutError(`${label} timed out`) : new Error(`${label} timed out`)), ms);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const doTranscribe = async (audio: Buffer, mime: string) => {
    if (closed) throw new Error("Local ASR provider is closed");
    if (!Buffer.isBuffer(audio) || audio.byteLength < 1 || audio.byteLength > MAX_AUDIO_BYTES) {
      throw new Error("Audio size is invalid");
    }
    if (!["audio/mp4", "audio/aac", "audio/wav", "audio/webm"].includes(mime)) {
      throw new Error("Audio MIME type is unsupported");
    }

    const startedAt = now();
    const directory = await mkdtemp(join(options.tempRoot ?? tmpdir(), "vpad-asr-"));
    chmodSync(directory, 0o700);
    const extension = mime === "audio/wav" ? ".wav" : mime === "audio/webm" ? ".webm" : mime === "audio/aac" ? ".aac" : ".m4a";
    const inputPath = join(directory, `input${extension}`);
    const wavPath = join(directory, "converted.wav");
    try {
      await writeFile(inputPath, audio, { mode: 0o600 });
      await withTimeout(runConversion(inputPath, wavPath, mime), conversionTimeoutMs, "Audio conversion");
      if (closed) throw new Error("Local ASR provider is closed");
      if (!worker) worker = makeWorker();
      try {
        const text = await withTimeout(worker.transcribe(wavPath), workerTimeoutMs, "ASR worker");
        return { text: text.trim(), durationMs: Math.max(0, now() - startedAt) };
      } catch (firstError) {
        const previous = worker;
        worker = undefined;
        await previous.close().catch(() => undefined);
        if (firstError instanceof WorkerResponseError || firstError instanceof WorkerTimeoutError || closed) throw firstError;
        worker = makeWorker();
        const retryWorker = worker;
        try {
          const text = await withTimeout(retryWorker.transcribe(wavPath), workerTimeoutMs, "ASR worker");
          return { text: text.trim(), durationMs: Math.max(0, now() - startedAt) };
        } catch (retryError) {
          worker = undefined;
          await retryWorker.close().catch(() => undefined);
          throw retryError;
        }
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };

  return {
    engineName: ENGINE_NAME,
    isAvailable,
    transcribe(audio, mime) {
      const task = transcribeChain.then(() => doTranscribe(audio, mime), () => doTranscribe(audio, mime));
      transcribeChain = task.then(() => undefined, () => undefined);
      return task;
    },
    async close() {
      closed = true;
      await transcribeChain;
      const activeWorker = worker;
      worker = undefined;
      await activeWorker?.close();
    },
  };
}
