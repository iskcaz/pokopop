import { afterEach, describe, expect, it, vi } from "vitest";
import { EncryptedSocket, formatPairingUrl, parsePairingString, savePairing } from "./protocol-client.js";

const SAMPLE_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

describe("pairing URL parsing & native formatting", () => {
  it("preserves https pageUrl and never emits capacitor://localhost links", () => {
    const raw = `https://deck.example/vpad/#room=r1&key=${SAMPLE_KEY}&relay=wss%3A%2F%2Fdeck.example%2Fvpad-ws`;
    const parsed = parsePairingString(raw);
    expect(parsed).toEqual({
      roomId: "r1",
      secretKey: SAMPLE_KEY,
      relay: "wss://deck.example/vpad-ws",
      pageUrl: "https://deck.example/vpad/",
    });

    // Inside Capacitor native shell, copy link must use saved https pageUrl instead of capacitor://localhost/
    const fromNative = formatPairingUrl(parsed!, "capacitor://localhost/");
    expect(fromNative.startsWith("https://deck.example/vpad/#")).toBe(true);
    expect(parsePairingString(fromNative)).toEqual(parsed);

    // Even for legacy stored pairings without pageUrl, derive canonical https URL from /vpad-ws relay
    const legacy = { roomId: "r1", secretKey: SAMPLE_KEY, relay: "wss://deck.example/vpad-ws" };
    expect(formatPairingUrl(legacy, "capacitor://localhost/").startsWith("https://deck.example/vpad/#")).toBe(true);

    // Unknown custom relay falls back to portable hash fragment, never capacitor://
    const custom = { roomId: "r1", secretKey: SAMPLE_KEY, relay: "wss://custom.example/ws" };
    const portable = formatPairingUrl(custom, "capacitor://localhost/");
    expect(portable.startsWith("#")).toBe(true);
    expect(parsePairingString(portable)).toEqual(custom);
  });

  it("ignores capacitor:// origin when parsing a pasted native link", () => {
    const parsed = parsePairingString(`capacitor://localhost/#room=r1&key=${SAMPLE_KEY}&relay=wss%3A%2F%2Fdeck.example%2Fvpad-ws`);
    expect(parsed?.pageUrl).toBeUndefined();
    expect(parsed?.roomId).toBe("r1");
  });

  it("rejects full URLs (including non-:// schemes) that carry pairing fields without a # fragment", () => {
    const q = `?mode=x&room=r1&key=${SAMPLE_KEY}&relay=wss%3A%2F%2Fdeck.example%2Fvpad-ws`;
    expect(parsePairingString(`https://deck.example/vpad/${q}`)).toBeNull();
    expect(parsePairingString(`https:deck.example/vpad/${q}`)).toBeNull();
    expect(parsePairingString(`vpad:pair${q}`)).toBeNull();
    expect(parsePairingString(`file:/pair${q}`)).toBeNull();
  });

  it("strips adminToken from shared URLs and returns empty string for LAN-only pairings without relay", () => {
    const adminPairing = {
      roomId: "r1",
      secretKey: SAMPLE_KEY,
      relay: "wss://relay.example/vpad-ws",
      hostId: "mac-12345678",
      pageUrl: "https://relay.example/vpad/",
      adminToken: "super-secret-admin-token-1234567890",
    };
    const shared = formatPairingUrl(adminPairing, "capacitor://localhost/");
    expect(shared.startsWith("https://relay.example/vpad/#")).toBe(true);
    expect(shared).not.toContain("adminToken");
    expect(shared).not.toContain("super-secret-admin-token");
    expect(parsePairingString(shared)?.adminToken).toBeUndefined();

    const lanOnly = {
      roomId: "r1",
      secretKey: SAMPLE_KEY,
      hostId: "mac-12345678",
      adminToken: "super-secret-admin-token-1234567890",
    };
    expect(formatPairingUrl(lanOnly, "capacitor://localhost/")).toBe("");
  });

  it("never stores an admin credential in native WebView localStorage", () => {
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    });
    vi.stubGlobal("Capacitor", { isNativePlatform: () => true });
    try {
      expect(savePairing({ roomId: "r1", secretKey: SAMPLE_KEY, relay: "wss://deck.example/vpad-ws", adminToken: "admin-token-1234567890" })).toBe(false);
      expect(values.size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("EncryptedSocket reconnectNow & stale socket isolation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("ignores delayed 4001 close events from a detached stale socket after reconnectNow(true)", async () => {
    const sockets: FakeSocket[] = [];
    class FakeSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = FakeSocket.OPEN;
      onopen: (() => void) | null = null;
      onclose: ((ev: { code: number }) => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      sent: string[] = [];
      closed = false;
      constructor(public url: string) {
        sockets.push(this);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.closed = true;
        this.readyState = FakeSocket.CLOSED;
      }
    }
    vi.stubGlobal("WebSocket", FakeSocket);

    const states: Array<[boolean, boolean]> = [];
    const errors: string[] = [];
    const client = new EncryptedSocket(
      { roomId: "r1", secretKey: SAMPLE_KEY, relay: "wss://deck.example/vpad-ws" },
      () => {},
      (r, d) => states.push([r, d]),
      (err) => errors.push(err),
    );

    await client.connect();
    expect(sockets).toHaveLength(1);
    const first = sockets[0]!;
    first.onopen?.();
    await first.onmessage?.({ data: JSON.stringify({ type: "joined", desktopOnline: true }) });
    expect(states.at(-1)).toEqual([true, true]);

    // Simulate returning from iOS sleep with a stale half-open socket
    await client.reconnectNow(true);
    expect(first.closed).toBe(true);
    expect(sockets).toHaveLength(2);
    const second = sockets[1]!;
    second.onopen?.();
    await second.onmessage?.({ data: JSON.stringify({ type: "joined", desktopOnline: true }) });
    expect(states.at(-1)).toEqual([true, true]);

    // Relay evicts the old half-open socket with code 4001 AFTER reconnect — must NOT poison the new socket!
    first.onclose?.({ code: 4001 });
    expect(errors).toEqual([]);
    expect(states.at(-1)).toEqual([true, true]);

    client.close();
  });

  it("cancels exponential backoff timer and connects immediately on reconnectNow()", async () => {
    vi.useFakeTimers();
    const sockets: FakeSocket[] = [];
    class FakeSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = FakeSocket.OPEN;
      onopen: (() => void) | null = null;
      onclose: ((ev: { code: number }) => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      constructor(public url: string) {
        sockets.push(this);
      }
      send() {}
      close() {
        this.readyState = FakeSocket.CLOSED;
      }
    }
    vi.stubGlobal("WebSocket", FakeSocket);

    const client = new EncryptedSocket(
      { roomId: "r1", secretKey: SAMPLE_KEY, relay: "wss://deck.example/vpad-ws" },
      () => {},
      () => {},
    );
    await client.connect();
    expect(sockets).toHaveLength(1);
    sockets[0]!.onclose?.({ code: 1006 });

    // Without waiting 800ms+ backoff, reconnectNow connects right away and does not double-open when timer would have fired
    await client.reconnectNow();
    expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sockets).toHaveLength(2);

    client.close();
  });
});
