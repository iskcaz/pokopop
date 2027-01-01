import { describe, expect, it } from "vitest";
import {
  clearSecurePairing,
  extractPluginError,
  formatSasCode,
  getNativePairingPlugin,
  guessDeviceName,
  loadSecurePairing,
  normalizeLanPairing,
  resolveLanDirectUrl,
  saveSecurePairing,
} from "./native-pairing.js";

describe("native pairing helpers", () => {
  it("formats 6-digit SAS codes with a centered space", () => {
    expect(formatSasCode("048291")).toBe("048 291");
    expect(formatSasCode("482 910")).toBe("482 910");
    expect(formatSasCode("1234")).toBe("1234");
  });

  it("detects Capacitor native PokeDeckPairing plugin strictly", () => {
    expect(getNativePairingPlugin({})).toBeNull();
    expect(getNativePairingPlugin({ Capacitor: { isNativePlatform: () => false, Plugins: {} } })).toBeNull();
    const fakePlugin = {
      addListener: async () => ({ remove: async () => {} }),
      startDiscovery: async () => {},
      stopDiscovery: async () => {},
      startLanPairing: async () => ({ requestId: "r", hostName: "Mac", code: "123456" }),
      pollLanPairing: async () => ({ status: "pending" as const }),
      cancelLanPairing: async () => {},
      scanQr: async () => ({ cancelled: true }),
    };
    expect(
      getNativePairingPlugin({
        Capacitor: { isNativePlatform: () => true, Plugins: { PokeDeckPairing: fakePlugin } },
      }),
    ).toBe(fakePlugin);
  });

  it("normalizes decrypted LAN pairing payloads and drops unsafe URLs", () => {
    expect(
      normalizeLanPairing({
        roomId: "room-1",
        secretKey: "secret-key",
        relay: "wss://deck.example/vpad-ws",
        pageUrl: "https://deck.example/vpad/?x=1#ignored",
      }),
    ).toEqual({
      roomId: "room-1",
      secretKey: "secret-key",
      relay: "wss://deck.example/vpad-ws",
      pageUrl: "https://deck.example/vpad/",
    });

    expect(
      normalizeLanPairing({
        roomId: "room-1",
        secretKey: "secret-key",
        relay: "wss://deck.example/vpad-ws",
        pageUrl: "capacitor://localhost/",
      }),
    ).toEqual({
      roomId: "room-1",
      secretKey: "secret-key",
      relay: "wss://deck.example/vpad-ws",
    });

    expect(
      normalizeLanPairing({
        roomId: "room-1",
        secretKey: "secret-key",
        relay: "https://deck.example/not-ws",
      }),
    ).toBeNull();

    expect(normalizeLanPairing({ roomId: "", secretKey: "k", relay: "wss://a.example/ws" })).toBeNull();

    // Supports LAN-only pairings (empty relay when hostId is present) and preserves adminToken.
    expect(
      normalizeLanPairing({
        roomId: "room-lan",
        secretKey: "secret-key",
        relay: "",
        hostId: "host-abc123",
        adminToken: "admin-token-1234567890",
      }),
    ).toEqual({
      roomId: "room-lan",
      secretKey: "secret-key",
      hostId: "host-abc123",
      adminToken: "admin-token-1234567890",
    });

    // Rejects pairings that have neither a valid relay nor a hostId.
    expect(normalizeLanPairing({ roomId: "room-lan", secretKey: "secret-key", relay: "" })).toBeNull();
  });

  it("round-trips Keychain helpers and validates resolved LAN direct URLs", async () => {
    let saved: unknown = null;
    const fakePlugin = {
      addListener: async () => ({ remove: async () => {} }),
      startDiscovery: async () => {},
      stopDiscovery: async () => {},
      startLanPairing: async () => ({ requestId: "r", hostName: "Mac", code: "123456" }),
      pollLanPairing: async () => ({ status: "pending" as const }),
      cancelLanPairing: async () => {},
      scanQr: async () => ({ cancelled: true }),
      saveSecurePairing: async ({ pairing }: { pairing: unknown }) => {
        saved = pairing;
        return { ok: true };
      },
      loadSecurePairing: async () => ({ pairing: saved }),
      clearSecurePairing: async () => {
        saved = null;
        return { ok: true };
      },
      resolveLanHost: async ({ hostId }: { hostId: string }) => ({
        url: hostId === "ok-host" ? "ws://192.168.1.9:51234/vpad-lan" : "http://evil.example/other",
      }),
    };
    const fakeWin = { Capacitor: { isNativePlatform: () => true, Plugins: { PokeDeckPairing: fakePlugin } } };
    const sample = {
      roomId: "r1",
      secretKey: "secret",
      hostId: "ok-host",
      adminToken: "admin-token-1234567890",
    };
    expect(await saveSecurePairing(sample, fakeWin)).toBe(true);
    expect(await loadSecurePairing(fakeWin)).toEqual(sample);
    expect(await resolveLanDirectUrl("ok-host", fakeWin)).toBe("ws://192.168.1.9:51234/vpad-lan");
    expect(await resolveLanDirectUrl("bad-host", fakeWin)).toBeNull();
    expect(await clearSecurePairing(fakeWin)).toBe(true);
    expect(await loadSecurePairing(fakeWin)).toBeNull();
  });

  it("supports synchronous Capacitor 9 addListener handles without assuming a Promise return", async () => {
    let removed = false;
    const syncPlugin = {
      addListener: () => ({ remove: () => { removed = true; } }),
      startDiscovery: async () => {},
      stopDiscovery: async () => {},
      startLanPairing: async () => ({ requestId: "r", hostName: "Mac", code: "123456" }),
      pollLanPairing: async () => ({ status: "pending" as const }),
      cancelLanPairing: async () => {},
      scanQr: async () => ({ cancelled: true }),
    };
    const plugin = getNativePairingPlugin({
      Capacitor: { isNativePlatform: () => true, Plugins: { PokeDeckPairing: syncPlugin } },
    });
    expect(plugin).not.toBeNull();
    const handle = await plugin!.addListener("hostsChanged", () => {});
    await Promise.resolve(handle.remove());
    expect(removed).toBe(true);
  });

  it("guesses clean Chinese/Apple device names and extracts plugin errors", () => {
    expect(guessDeviceName("Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X)")).toBe("iPhone");
    expect(guessDeviceName("Mozilla/5.0 (iPad; CPU OS 19_0 like Mac OS X)")).toBe("iPad");
    expect(guessDeviceName("Mozilla/5.0 (Linux; Android 15)")).toBe("手机");
    expect(extractPluginError(new Error("电脑正在处理其他配对请求。"), "fallback")).toBe("电脑正在处理其他配对请求。");
    expect(extractPluginError({}, "fallback")).toBe("fallback");
  });
});
