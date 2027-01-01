import { afterEach, describe, expect, it, vi } from "vitest";
import { decryptEnvelope, deriveDirectionKeys, encryptEnvelope, randomSessionNonce, type HostSnapshot } from "@vpad/protocol";
import { connect } from "./connection.js";

const SAMPLE_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

describe("connection half-open recovery during in-flight send", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("forces reconnect after ACK timeout if network switched while a send was pending", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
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
      closed = false;
      constructor(public url: string) {
        sockets.push(this);
      }
      send() {}
      close() {
        this.closed = true;
        this.readyState = FakeSocket.CLOSED;
      }
    }
    const win = new EventTarget();
    const doc = Object.assign(new EventTarget(), { hidden: false });
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);

    const pairing = { roomId: "r1", secretKey: SAMPLE_KEY, relay: "wss://deck.example/vpad-ws" };
    const link = connect(pairing, {
      snapshot: () => {},
      status: () => {},
      notice: () => {},
    });

    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    const first = sockets[0]!;
    first.onopen?.();
    await first.onmessage?.({ data: JSON.stringify({ type: "joined", desktopOnline: true }) });

    // Deliver a valid encrypted host.snapshot so connection enters online state
    const keys = await deriveDirectionKeys(SAMPLE_KEY, "r1");
    const snap: HostSnapshot = {
      type: "host.snapshot",
      hostId: "h1",
      hostName: "Mac",
      agents: [
        {
          agentBrand: "Antigravity",
          tasks: [{ taskId: "t1", agentBrand: "Antigravity", title: "vpad", sourceType: "desktop", status: "idle", updatedAt: 1, autoSubmitDefault: true }],
        },
      ],
    };
    const env = await encryptEnvelope(snap, {
      roomId: "r1",
      direction: "desktop-to-mobile",
      senderId: "h1",
      sessionNonce: randomSessionNonce(),
      seq: 1,
      key: keys["desktop-to-mobile"],
    });
    await first.onmessage?.({ data: JSON.stringify(env) });

    // Start a send into a half-open socket, and fire `online` while ACK is pending
    const sendPromise = link.send(snap.agents[0]!.tasks[0]!, "body", "hello", true);
    win.dispatchEvent(new Event("online"));
    // Must not drop socket mid-ACK before timeout
    expect(sockets).toHaveLength(1);

    // Once the 8s ACK timeout expires, stalePending must trigger immediate forced reconnect!
    await vi.advanceTimersByTimeAsync(8_050);
    const error = await sendPromise;
    expect(error).toContain("超时");
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    expect(first.closed).toBe(true);

    link.close();
  });

  it("retains pending reconnect across background ACK timeout and reconnects immediately on brief return to foreground", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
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
      closed = false;
      constructor(public url: string) {
        sockets.push(this);
      }
      send() {}
      close() {
        this.closed = true;
        this.readyState = FakeSocket.CLOSED;
      }
    }
    const win = new EventTarget();
    const doc = Object.assign(new EventTarget(), { hidden: false });
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);

    const pairing = { roomId: "r1", secretKey: SAMPLE_KEY, relay: "wss://deck.example/vpad-ws" };
    const link = connect(pairing, { snapshot: () => {}, status: () => {}, notice: () => {} });
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    const first = sockets[0]!;
    first.onopen?.();
    await first.onmessage?.({ data: JSON.stringify({ type: "joined", desktopOnline: true }) });

    const keys = await deriveDirectionKeys(SAMPLE_KEY, "r1");
    const snap: HostSnapshot = {
      type: "host.snapshot",
      hostId: "h1",
      hostName: "Mac",
      agents: [{ agentBrand: "Antigravity", tasks: [{ taskId: "t1", agentBrand: "Antigravity", title: "vpad", sourceType: "desktop", status: "idle", updatedAt: 1, autoSubmitDefault: true }] }],
    };
    const env = await encryptEnvelope(snap, {
      roomId: "r1",
      direction: "desktop-to-mobile",
      senderId: "h1",
      sessionNonce: randomSessionNonce(),
      seq: 1,
      key: keys["desktop-to-mobile"],
    });
    await first.onmessage?.({ data: JSON.stringify(env) });

    // Send starts, network switches, user backgrounds at 1s, ACK times out at 8s while hidden, returns at 8.2s (<10s hidden!)
    const sendPromise = link.send(snap.agents[0]!.tasks[0]!, "body", "hello", true);
    win.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(1_000);
    doc.hidden = true;
    doc.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(7_050);
    expect(await sendPromise).toContain("超时");
    expect(sockets).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(200);
    doc.hidden = false;
    doc.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    expect(first.closed).toBe(true);

    link.close();
  });

  it("prefers LAN direct transport, falls back to relay on drop, and attaches adminToken to admin requests", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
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
    const win = new EventTarget();
    const doc = Object.assign(new EventTarget(), { hidden: false });
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);

    const transports: Array<string | undefined> = [];
    const pairing = {
      roomId: "r-lan",
      secretKey: SAMPLE_KEY,
      hostId: "host-lan",
      relay: "wss://relay.example/vpad-ws",
      adminToken: "admin-token-1234567890",
    };
    const link = connect(
      pairing,
      {
        snapshot: () => {},
        status: (_on, _host, _code, transport) => transports.push(transport),
        notice: () => {},
      },
      {
        resolveEndpoint: async (p, preferLan) =>
          preferLan ? { url: "ws://192.168.1.8:54321/vpad-lan", transport: "lan" } : { url: p.relay!, transport: "relay" },
      },
    );

    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    expect(sockets[0]!.url).toBe("ws://192.168.1.8:54321/vpad-lan");

    // Simulate LAN drop -> immediate single fallback to public relay
    sockets[0]!.onclose?.({ code: 1006 });
    await vi.advanceTimersByTimeAsync(10);
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    expect(sockets[1]!.url).toBe("wss://relay.example/vpad-ws");

    const second = sockets[1]!;
    second.onopen?.();
    await second.onmessage?.({ data: JSON.stringify({ type: "joined", desktopOnline: true }) });
    const keys = await deriveDirectionKeys(SAMPLE_KEY, "r-lan");
    const snap: HostSnapshot = {
      type: "host.snapshot",
      hostId: "host-lan",
      hostName: "Mac",
      capabilities: { transport: "relay", callerRole: "admin", pairingLocked: false, trustedDeviceCount: 2 },
      agents: [],
    };
    const snapEnv = await encryptEnvelope(snap, {
      roomId: "r-lan",
      direction: "desktop-to-mobile",
      senderId: "host-lan",
      sessionNonce: randomSessionNonce(),
      seq: 1,
      key: keys["desktop-to-mobile"],
    });
    await second.onmessage?.({ data: JSON.stringify(snapEnv) });
    expect(transports.at(-1)).toBe("relay");

    // Admin request automatically attaches adminToken inside encrypted envelope
    const adminPromise = link.admin({ action: "set_pairing_lock", locked: true });
    await vi.waitFor(() => expect(second.sent.length).toBeGreaterThanOrEqual(2));
    const outbound = JSON.parse(second.sent.at(-1)!);
    const decrypted = await decryptEnvelope(outbound, keys["mobile-to-desktop"]);
    expect(decrypted).toMatchObject({
      type: "admin.request",
      action: "set_pairing_lock",
      locked: true,
      adminToken: "admin-token-1234567890",
    });

    const respEnv = await encryptEnvelope(
      {
        type: "admin.response",
        requestId: decrypted.type === "admin.request" ? decrypted.requestId : "",
        action: "set_pairing_lock",
        ok: true,
        reasonCode: "OK",
        pairingLocked: true,
        canManageDevices: true,
      },
      {
        roomId: "r-lan",
        direction: "desktop-to-mobile",
        senderId: "host-lan",
        sessionNonce: snapEnv.sessionNonce,
        seq: 2,
        key: keys["desktop-to-mobile"],
      },
    );
    await second.onmessage?.({ data: JSON.stringify(respEnv) });
    const adminResult = await adminPromise;
    expect(adminResult.ok).toBe(true);
    expect(adminResult.response?.pairingLocked).toBe(true);

    link.close();
  });
});
