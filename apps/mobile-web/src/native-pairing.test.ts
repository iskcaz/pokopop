import { describe, expect, it } from "vitest";
import {
  clearSecurePairing,
  extractPluginError,
  formatSasCode,
  getNativePairingPlugin,
  guessDeviceName,
  loadSecurePairing,
  normalizeLanPairing,
  parseLanDiscoveryUri,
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
      startLanPairingDirect: async () => ({ requestId: "direct-r", hostName: "Windows PC", code: "654321" }),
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
    expect(guessDeviceName("Mozilla/5.0 (Linux; Android 15)")).toBe("Android");
    expect(extractPluginError(new Error("电脑正在处理其他配对请求。"), "fallback")).toBe("电脑正在处理其他配对请求。");
    expect(extractPluginError({}, "fallback")).toBe("fallback");
  });

  it("parses only keyless private IPv4 LAN discovery codes", () => {
    expect(parseLanDiscoveryUri("pokopop://lan?ip=192.168.1.20&port=43123&hostId=ABCDEF012345&name=Mac")).toEqual({
      host: "192.168.1.20", port: 43123, hostId: "abcdef012345", hostName: "Mac",
    });
    for (const ip of ["10.4.2.1", "172.16.10.2", "172.31.255.254"]) {
      expect(parseLanDiscoveryUri("pokopop://lan?ip=" + ip + "&port=43123&hostId=abcdef012345")).not.toBeNull();
    }
    for (const raw of [
      "pokopop://lan?ip=" + [8, 8, 8, 8].join(".") + "&port=43123&hostId=abcdef012345",
      "pokopop://lan?ip=" + [127, 0, 0, 1].join(".") + "&port=43123&hostId=abcdef012345",
      "pokopop://lan?ip=" + [169, 254, 1, 1].join(".") + "&port=43123&hostId=abcdef012345",
      "pokopop://lan?ip=172." + "32.1.1&port=43123&hostId=abcdef012345",
      "pokopop://lan?ip=10.999.0.1&port=43123&hostId=abcdef012345",
      "pokopop://lan?ip=192.168.1.20&port=0&hostId=abcdef012345",
      "pokopop://lan?ip=192.168.1.20&port=43123&hostId=bad",
      "pokopop://lan?ip=192.168.1.20&port=43123&hostId=abcdef012345&key=secret",
      "pokopop://lan?ip=192.168.1.20&port=43123&hostId=abcdef012345&secret=secret",
      "pokopop://lan?ip=192.168.1.20&port=43123&hostId=abcdef012345&token=secret",
      "pokopop://lan?ip=192.168.1.20&port=43123&hostId=abcdef012345&hostId=abcdef012345",
    ]) expect(parseLanDiscoveryUri(raw)).toBeNull();
  });

  it("supports the optional direct-pairing call on a native plugin", async () => {
    const direct = {
      requestId: "direct-r", hostName: "Windows PC", code: "654321",
    };
    let received: unknown;
    const startLanPairingDirect = async (options: unknown) => { received = options; return direct; };
    const fakePlugin = {
      addListener: () => ({ remove: () => {} }),
      startDiscovery: async () => {}, stopDiscovery: async () => {},
      startLanPairing: async () => ({ requestId: "r", hostName: "Mac", code: "123456" }),
      startLanPairingDirect,
      pollLanPairing: async () => ({ status: "pending" as const }),
      cancelLanPairing: async () => {}, scanQr: async () => ({ cancelled: true }),
    };
    const plugin = getNativePairingPlugin({
      Capacitor: { isNativePlatform: () => true, Plugins: { PokeDeckPairing: fakePlugin } },
    });
    expect(plugin?.startLanPairingDirect).toBe(startLanPairingDirect);
    const options = {
      host: "192.168.1.20", port: 43123, hostId: "abcdef012345",
      deviceId: "phone-1", deviceName: "Android",
    };
    expect(await plugin?.startLanPairingDirect?.(options)).toEqual(direct);
    expect(received).toEqual(options);
  });
});
