import { fromBase64, toBase64, type AudioTranscribeChunk } from "@vpad/protocol";

export type VoiceEngine = "system" | "ios_local" | "mac_local";
export type LocalModelVariant = "small" | "turbo";

export interface LocalModelStatus {
  ok?: boolean;
  supported?: boolean;
  state: "idle" | "downloading" | "loading" | "ready" | "error";
  variant: LocalModelVariant;
  progress: number;
  downloadedVariants: LocalModelVariant[];
  activeVariant: LocalModelVariant;
}

export const voiceEngineOptions = (nativeAvailable: boolean, modelSupported = true) =>
  nativeAvailable && modelSupported
    ? [{ value: "system", label: "系统自带" }, { value: "ios_local", label: "手机离线" }, { value: "mac_local", label: "电脑算力" }]
    : [{ value: "system", label: "系统自带" }, { value: "mac_local", label: "电脑算力" }];

export function availableVoiceEngines(nativeAvailable: boolean, status?: LocalModelStatus) {
  return voiceEngineOptions(nativeAvailable, status?.supported !== false);
}

export interface NativeVoiceRecordingStopResult {
  ok: boolean;
  empty?: boolean;
  cancelled?: boolean;
  audioBase64?: string;
  mime?: AudioTranscribeChunk["mime"];
  text?: string;
  durationMs?: number;
  variant?: LocalModelVariant;
}

export interface VoiceListenerHandle {
  remove: () => Promise<void> | void;
}

export interface NativeVoicePlugin {
  startRecording(): Promise<{ ok: boolean; denied?: boolean; cancelled?: boolean }>;
  stopRecording(options: { mode: "mac_audio" | "ios_local" }): Promise<NativeVoiceRecordingStopResult>;
  cancelRecording(): Promise<{ ok: boolean }>;
  getLocalModelStatus(): Promise<LocalModelStatus>;
  downloadLocalModel(options: { variant: LocalModelVariant }): Promise<LocalModelStatus>;
  deleteLocalModel(options?: { variant?: LocalModelVariant }): Promise<LocalModelStatus>;
  // Capacitor 9 native-bridge cap.addListener returns a synchronous { remove } handle;
  // unioning with Promise prevents unsafe direct .then() chaining at compile time.
  addListener(
    eventName: "localModelProgress",
    listener: (status: LocalModelStatus) => void,
  ): VoiceListenerHandle | Promise<VoiceListenerHandle>;
  addListener(
    eventName: "audioLevel",
    listener: (payload: { level?: number }) => void,
  ): VoiceListenerHandle | Promise<VoiceListenerHandle>;
}

export const MAX_AUDIO_BYTES = 512 * 1024;
export const MAX_AUDIO_CHUNKS = 16;
// 32,768 raw bytes -> 43,692 base64 chars, safely under protocol 44,000 char chunk cap & 64 KiB relay frame cap.
export const AUDIO_CHUNK_RAW_BYTES = 32 * 1024;

interface CapacitorVoiceWindow {
  Capacitor?: {
    isNativePlatform?: () => boolean;
    Plugins?: {
      PokeDeckVoice?: Partial<NativeVoicePlugin>;
    };
  };
}

export function getNativeVoicePlugin(win: unknown = globalThis.window): NativeVoicePlugin | null {
  const cap = (win as CapacitorVoiceWindow | undefined)?.Capacitor;
  if (!cap?.isNativePlatform?.()) return null;
  const plugin = cap.Plugins?.PokeDeckVoice;
  if (
    !plugin ||
    typeof plugin.startRecording !== "function" ||
    typeof plugin.stopRecording !== "function" ||
    typeof plugin.cancelRecording !== "function" ||
    typeof plugin.getLocalModelStatus !== "function" ||
    typeof plugin.downloadLocalModel !== "function" ||
    typeof plugin.deleteLocalModel !== "function"
  ) {
    return null;
  }
  return plugin as NativeVoicePlugin;
}

export function splitAudioBase64Chunks(
  audioBase64: string,
  chunkBytes = AUDIO_CHUNK_RAW_BYTES,
): { chunks: string[]; totalBytes: number } {
  const trimmed = audioBase64.trim();
  if (!trimmed) throw new Error("AUDIO_EMPTY");
  const raw = fromBase64(trimmed);
  if (raw.byteLength === 0) throw new Error("AUDIO_EMPTY");
  if (raw.byteLength > MAX_AUDIO_BYTES) throw new Error("AUDIO_TOO_LARGE");
  const size = Math.max(1, Math.min(chunkBytes, AUDIO_CHUNK_RAW_BYTES));
  const chunks: string[] = [];
  for (let offset = 0; offset < raw.byteLength; offset += size) {
    chunks.push(toBase64(raw.subarray(offset, Math.min(offset + size, raw.byteLength))));
  }
  if (chunks.length > MAX_AUDIO_CHUNKS) throw new Error("AUDIO_TOO_LARGE");
  return { chunks, totalBytes: raw.byteLength };
}

export function encodePcm16Wav(samples: Float32Array, sampleRate = 16_000): Uint8Array {
  const numSamples = samples.length;
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);
  const writeString = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i += 1) view.setUint8(offset + i, value.charCodeAt(i));
  };
  writeString(0, "RIFF");
  view.setUint32(4, 36 + numSamples * 2, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(36, "data");
  view.setUint32(40, numSamples * 2, true);
  let offset = 44;
  for (let i = 0; i < numSamples; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i]!));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }
  return new Uint8Array(buffer);
}

export function downsampleTo16k(input: Float32Array, inputRate: number): Float32Array {
  if (inputRate <= 0 || input.length === 0) return new Float32Array(0);
  if (inputRate === 16_000) return input;
  const ratio = inputRate / 16_000;
  const outLength = Math.max(1, Math.floor(input.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
    let sum = 0;
    for (let j = start; j < end; j += 1) sum += input[j]!;
    out[i] = sum / (end - start);
  }
  return out;
}

export interface WebClipRecorder {
  start(): Promise<{ ok: boolean; denied?: boolean }>;
  stop(): Promise<{ ok: boolean; empty?: boolean; audioBase64?: string; mime?: AudioTranscribeChunk["mime"]; durationMs?: number }>;
  cancel(): Promise<void>;
}

/** Browser-side clip recorder for Mac local ASR: prefers native Safari audio/mp4, falls back to 16kHz mono WAV. */
export function createWebClipRecorder(): WebClipRecorder {
  let stream: MediaStream | null = null;
  let recorder: MediaRecorder | null = null;
  let chunks: Blob[] = [];
  let startedAt = 0;
  let maxTimer: ReturnType<typeof setTimeout> | undefined;

  const cleanup = () => {
    clearTimeout(maxTimer);
    maxTimer = undefined;
    if (stream) {
      for (const track of stream.getTracks()) track.stop();
      stream = null;
    }
    recorder = null;
    chunks = [];
  };

  return {
    async start() {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
        return { ok: false };
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
      } catch (err) {
        const name = (err as { name?: string })?.name ?? "";
        if (name === "NotAllowedError" || name === "PermissionDeniedError") return { ok: false, denied: true };
        return { ok: false };
      }
      const preferred = ["audio/mp4", "audio/aac", "audio/webm;codecs=opus", "audio/webm"].find((t) =>
        MediaRecorder.isTypeSupported?.(t),
      );
      chunks = [];
      recorder = preferred ? new MediaRecorder(stream, { mimeType: preferred, audioBitsPerSecond: 24_000 }) : new MediaRecorder(stream);
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunks.push(ev.data);
      };
      startedAt = performance.now();
      recorder.start();
      maxTimer = setTimeout(() => {
        if (recorder && recorder.state === "recording") recorder.stop();
      }, 45_000);
      return { ok: true };
    },

    async stop() {
      const rec = recorder;
      if (!rec) {
        cleanup();
        return { ok: true, empty: true };
      }
      const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
      const mimeRaw = rec.mimeType || "audio/mp4";
      await new Promise<void>((resolve) => {
        if (rec.state === "inactive") {
          resolve();
          return;
        }
        rec.onstop = () => resolve();
        try {
          rec.stop();
        } catch {
          resolve();
        }
      });
      const blob = new Blob(chunks, { type: mimeRaw });
      cleanup();
      if (durationMs < 250 || blob.size === 0) return { ok: true, empty: true };
      const normalizedMime: AudioTranscribeChunk["mime"] = mimeRaw.startsWith("audio/mp4")
        ? "audio/mp4"
        : mimeRaw.startsWith("audio/aac")
          ? "audio/aac"
          : mimeRaw.startsWith("audio/wav")
            ? "audio/wav"
            : "audio/webm";
      if (normalizedMime !== "audio/webm") {
        const buf = new Uint8Array(await blob.arrayBuffer());
        if (buf.byteLength > MAX_AUDIO_BYTES) throw new Error("录音超过上限，请缩短后再说");
        return { ok: true, audioBase64: toBase64(buf), mime: normalizedMime, durationMs };
      }
      // macOS afconvert cannot decode webm without ffmpeg: transcode in-browser to compact 16kHz mono PCM WAV.
      const AudioCtx = globalThis.AudioContext || (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) throw new Error("当前浏览器暂不支持此音频格式");
      const ctx = new AudioCtx();
      try {
        const decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
        const mono = downsampleTo16k(decoded.getChannelData(0), decoded.sampleRate);
        const wav = encodePcm16Wav(mono, 16_000);
        if (wav.byteLength > MAX_AUDIO_BYTES) throw new Error("网页端单次录音超过 15 秒上限，请缩短后再说");
        return { ok: true, audioBase64: toBase64(wav), mime: "audio/wav", durationMs };
      } finally {
        void ctx.close().catch(() => {});
      }
    },

    async cancel() {
      if (recorder && recorder.state !== "inactive") {
        try {
          recorder.stop();
        } catch {}
      }
      cleanup();
    },
  };
}
