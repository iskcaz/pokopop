import { describe, expect, it } from "vitest";
import { fromBase64, toBase64 } from "@vpad/protocol";
import {
  AUDIO_CHUNK_RAW_BYTES,
  downsampleTo16k,
  encodePcm16Wav,
  getNativeVoicePlugin,
  MAX_AUDIO_BYTES,
  splitAudioBase64Chunks,
  availableVoiceEngines,
} from "./voice-engine.js";

describe("voice-engine helpers", () => {
  it("hides iPhone-only offline voice when native status says unsupported and keeps iOS default compatible", () => {
    expect(availableVoiceEngines(true, {
      supported: false, state: "idle", variant: "small", progress: 0, downloadedVariants: [], activeVariant: "small",
    })).toEqual([{ value: "system", label: "系统自带" }, { value: "mac_local", label: "电脑算力" }]);
    expect(availableVoiceEngines(true).map(option => option.value)).toEqual(["system", "ios_local", "mac_local"]);
  });
  it("splits binary audio into valid padded base64 chunks under protocol bounds", () => {
    const raw = new Uint8Array(AUDIO_CHUNK_RAW_BYTES * 2 + 123);
    for (let i = 0; i < raw.length; i += 1) raw[i] = i & 0xff;
    const { chunks, totalBytes } = splitAudioBase64Chunks(toBase64(raw));
    expect(totalBytes).toBe(raw.length);
    expect(chunks).toHaveLength(3);
    expect(chunks.every((c) => c.length <= 44_000)).toBe(true);
    const reassembled = new Uint8Array(chunks.reduce((sum, c) => sum + fromBase64(c).byteLength, 0));
    let offset = 0;
    for (const chunk of chunks) {
      const part = fromBase64(chunk);
      reassembled.set(part, offset);
      offset += part.byteLength;
    }
    expect(reassembled).toEqual(raw);
  });

  it("rejects empty or oversized audio cleanly", () => {
    expect(() => splitAudioBase64Chunks("")).toThrow("AUDIO_EMPTY");
    const tooLarge = new Uint8Array(MAX_AUDIO_BYTES + 1);
    expect(() => splitAudioBase64Chunks(toBase64(tooLarge))).toThrow("AUDIO_TOO_LARGE");
  });

  it("downsamples and encodes valid 16kHz mono 16-bit PCM WAV headers", () => {
    const mono48k = new Float32Array(480);
    mono48k.fill(0.5);
    const mono16k = downsampleTo16k(mono48k, 48_000);
    expect(mono16k.length).toBe(160);
    const wav = encodePcm16Wav(mono16k, 16_000);
    expect(wav.byteLength).toBe(44 + 160 * 2);
    expect(String.fromCharCode(...wav.slice(0, 4))).toBe("RIFF");
    expect(String.fromCharCode(...wav.slice(8, 12))).toBe("WAVE");
  });

  it("detects Capacitor native PokeDeckVoice plugin strictly", () => {
    expect(getNativeVoicePlugin({})).toBeNull();
    const fake = {
      startRecording: async () => ({ ok: true }),
      stopRecording: async () => ({ ok: true }),
      cancelRecording: async () => ({ ok: true }),
      getLocalModelStatus: async () => ({ state: "idle", variant: "small", progress: 0, downloadedVariants: [], activeVariant: "small" }),
      downloadLocalModel: async () => ({ state: "ready", variant: "small", progress: 1, downloadedVariants: ["small"], activeVariant: "small" }),
      deleteLocalModel: async () => ({ state: "idle", variant: "small", progress: 0, downloadedVariants: [], activeVariant: "small" }),
    };
    expect(
      getNativeVoicePlugin({
        Capacitor: { isNativePlatform: () => true, Plugins: { PokeDeckVoice: fake } },
      }),
    ).toBe(fake);
  });
});
