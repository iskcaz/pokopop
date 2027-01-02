import { execFileSync } from "node:child_process";
import { createDecipheriv, createECDH, createHash, hkdfSync } from "node:crypto";
import { EventEmitter, on, once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { request } from "node:http";
import { WebSocket } from "ws";
import {
  decryptEnvelope, deriveDirectionKeys, deriveRoomToken, encryptEnvelope, randomSessionNonce,
  SessionReplayRegistry, type ProtocolMessage,
} from "@vpad/protocol";
import { DesktopCore, startDesktopDaemon } from "./index.js";
import { createRelayServer } from "@vpad/relay";
import { createLanPairingServer, deriveLanKeys, sealPairing, startLanPairingServer, type LanPairingOptions } from "./lan-pairing.js";

const native = vi.hoisted(() => ({ spawn: vi.fn(), execFile: vi.fn() }));
vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(), ...native,
}));

const pairing = {
  roomId: "room-test", secretKey: Buffer.alloc(32, 7).toString("base64"),
  relay: "wss://relay.example", pageUrl: "https://example.org/pad/",
};
const host = { hostName: "测试 Mac", hostId: "test-mac" };
const from64 = (value: string) => Buffer.from(value, "base64");
const toHex = (value: Buffer) => value.toString("hex");
const fixture = {
  // P-256 private scalars 1 and 28. The digest has the high bit set and the SAS needs zero padding.
  client: "BGsX0fLhLEJH+Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT+NC4v4af5uO5+tKfA+eFivOM1drMV7Oy7ZAaDe/UfU=",
  server: "BDjYb6VbT9FYbF8F+ues/E02y9z3+mISkzkkb2nEMA5OP5O4Wkq9Dyd/9qaJCecCLvi5/LuR2Ju3n5MNwP9p5Hs=",
  secret: "38d86fa55b4fd1586c5f05fae7acfc4d36cbdcf7fa62129339246f69c4300e4e",
  code: "060145",
  key: "c8ddf6a50d17f4bdc2ee6cc07f8923dcbaee9e8c8936ec1b95f10e3003f23493",
  requestId: "12345678-1234-4123-8123-123456789abc",
  sealed: {
    iv: "AAECAwQFBgcICQoL",
    ciphertext: "DcxxTxGw1TXzufmUeMuACsMUj9TJIlEfLTVPkZkF5+v4tPQHAcJBobkF5oxKpSieL0/PjwJgpBi+wRJUao9ZOK5VcvdWKpcj4j0DlC/RKsclpz6sLBnjdKfEA7eb40JLuLlB0GyEIcJ0UssK4teg2xE8unkHLkKzviYUWP8u57DyVJTLU3N9mJS6Ydo7nernoS9H+w==",
    tag: "T6sKg9v4mTbEl+1rb5YGYQ==",
  },
};

describe("PokoPop LAN v1 interoperability", () => {
  it("matches the fixed X9.63, ECDH, SAS, HKDF and GCM bytes", () => {
    const client = createECDH("prime256v1");
    const server = createECDH("prime256v1");
    client.setPrivateKey(Buffer.from([1]));
    server.setPrivateKey(Buffer.from([28]));
    expect(client.getPublicKey("base64")).toBe(fixture.client);
    expect(server.getPublicKey("base64")).toBe(fixture.server);
    const secret = server.computeSecret(client.getPublicKey());
    expect(toHex(secret)).toBe(fixture.secret);
    const { code, wrapKey } = deriveLanKeys(client.getPublicKey(), server.getPublicKey(), secret);
    expect(code).toBe(fixture.code);
    expect(toHex(wrapKey)).toBe(fixture.key);
    expect(sealPairing(wrapKey, fixture.requestId, pairing, from64(fixture.sealed.iv))).toEqual(fixture.sealed);
  });

  it.skipIf(process.platform !== "darwin")("runs the actual iOS CryptoKit implementation on the same vector", () => {
    const plugin = readFileSync(new URL("../../ios/ios/App/App/PokeDeckPairingPlugin.swift", import.meta.url), "utf8");
    const cache = mkdtempSync(join(tmpdir(), "pokedeck-swift-"));
    try {
      const output = execFileSync("swift", ["-module-cache-path", cache, "-"], {
        timeout: 55_000, encoding: "utf8",
        input: `${plugin}
let client = try P256.KeyAgreement.PrivateKey(rawRepresentation: Data(repeating: 0, count: 31) + Data([1]))
let server = try P256.KeyAgreement.PrivateKey(rawRepresentation: Data(repeating: 0, count: 31) + Data([28]))
let secret = try client.sharedSecretFromKeyAgreement(with: server.publicKey)
let crypto = try LanPairingCrypto(privateKey: client, serverPublicKey: server.publicKey.x963Representation)
let payload = try crypto.open(requestId: "${fixture.requestId}", iv: Data(base64Encoded: "${fixture.sealed.iv}")!,
    ciphertext: Data(base64Encoded: "${fixture.sealed.ciphertext}")!, tag: Data(base64Encoded: "${fixture.sealed.tag}")!)
print(client.publicKey.x963Representation.base64EncodedString())
print(server.publicKey.x963Representation.base64EncodedString())
print(secret.withUnsafeBytes { Data($0).base64EncodedString() })
print(crypto.code)
print(crypto.wrapKey.withUnsafeBytes { Data($0).base64EncodedString() })
print(payload.base64EncodedString())
`,
      });
      expect(output.trim().split("\n")).toEqual([
        fixture.client, fixture.server, Buffer.from(fixture.secret, "hex").toString("base64"),
        fixture.code, Buffer.from(fixture.key, "hex").toString("base64"), Buffer.from(JSON.stringify(pairing)).toString("base64"),
      ]);
    } finally {
      rmSync(cache, { recursive: true, force: true });
    }
  }, 60_000);
});

type Server = ReturnType<typeof createLanPairingServer>;
const servers = new Set<Server>();
afterEach(async () => {
  await Promise.all(Array.from(servers, server => new Promise<void>(resolve => server.close(() => resolve()))));
  servers.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

// Exercise Node's real HTTP parser and response writer even in sandboxes that forbid listen().
async function http(server: Server, path: string, body?: object | string, ip = "192.0.2.1", chunked = false) {
  const chunks: Buffer[] = [];
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, callback) { chunks.push(chunk); callback(); },
  });
  Object.assign(socket, { remoteAddress: ip });
  const done = once(socket, "finish");
  server.emit("connection", socket);
  const data = typeof body === "string" ? body : JSON.stringify(body ?? "");
  const length = Buffer.byteLength(data);
  const framing = chunked ? "Transfer-Encoding: chunked" : "Content-Length: " + length;
  const content = chunked ? length.toString(16) + "\r\n" + data + "\r\n0\r\n\r\n" : data;
  const headers = body === undefined ? "" : `Content-Type: application/json\r\n${framing}\r\n`;
  socket.push(`${body === undefined ? "GET" : "POST"} ${path} HTTP/1.1\r\nHost: localhost\r\n${headers}\r\n${body === undefined ? "" : content}`);
  await done;
  socket.destroy();
  const [head, json] = Buffer.concat(chunks).toString().split("\r\n\r\n");
  expect(head).toContain("Cache-Control: no-store");
  expect(head).toContain("Content-Length: " + Buffer.byteLength(json!));
  return { status: Number(head!.split(" ")[1]), body: JSON.parse(json!) };
}

function setup(core?: DesktopCore) {
  let decide!: (approval: boolean) => void;
  const promptUser = vi.fn<NonNullable<LanPairingOptions["promptUser"]>>(() => new Promise(resolve => { decide = resolve; }));
  const trust = vi.fn();
  const server = createLanPairingServer({ ...host, pairing, ...(core ? { core } : {}), promptUser, onApproveDevice: trust, advertiseBonjour: false });
  servers.add(server);
  const client = createECDH("prime256v1");
  const request = { deviceName: "手机 iPhone", deviceId: "phone-1", clientPublicKey: client.generateKeys("base64") };
  const start = (patch = {}, ip?: string) => http(server, "/pair/request", { ...request, ...patch }, ip);
  const poll = async ({ requestId, pollToken }: { requestId: string; pollToken: string }) =>
    (await http(server, `/pair/status?id=${requestId}&token=${pollToken}`)).body;
  return { server, start, poll, request, client, trust, promptUser, decide: (allowed: boolean) => decide(allowed) };
}

describe.skipIf(process.platform !== "darwin")("macOS pairing integrations", () => {
  it("keeps secrets out of Bonjour and terminates the registration on close", async () => {
    const child = Object.assign(new EventEmitter(), { kill: vi.fn(), exitCode: null, signalCode: null });
    native.spawn.mockReturnValueOnce(child);
    const server = createLanPairingServer({ ...host, pairing, onApproveDevice: vi.fn() });
    servers.add(server);
    vi.spyOn(server, "address").mockReturnValue({ address: "0.0.0.0", family: "IPv4", port: 12345 });
    server.emit("listening");
    expect(native.spawn).toHaveBeenCalledExactlyOnceWith("/usr/bin/dns-sd", [
      "-R", host.hostName, "_pokedeck._tcp", "local", "12345", "ver=1", "hostId=test-mac",
    ], { stdio: "ignore" });
    const closed = once(server, "close");
    server.close();
    await closed;
    servers.delete(server);
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it("advertises direct=1 alongside only a truncated hostId and version on a direct endpoint", () => {
    const child = Object.assign(new EventEmitter(), { kill: vi.fn(), exitCode: null, signalCode: null });
    native.spawn.mockReturnValueOnce(child);
    const server = createLanPairingServer({
      ...host, hostId: "abcdefghijklmn", pairing, core: new DesktopCore(), onApproveDevice: vi.fn(),
      credentials: { ...pairing, roomToken: "test" },
    });
    servers.add(server);
    vi.spyOn(server, "address").mockReturnValue({ address: "0.0.0.0", family: "IPv4", port: 12345 });
    server.emit("listening");
    expect(native.spawn).toHaveBeenCalledExactlyOnceWith("/usr/bin/dns-sd", [
      "-R", host.hostName, "_pokedeck._tcp", "local", "12345", "ver=1", "hostId=abcdefghijkl", "direct=1",
    ], { stdio: "ignore" });
  });

  it("passes the message as data, defaults to rejection and requires an explicit allow", async () => {
    const trust = vi.fn();
    const server = createLanPairingServer({ ...host, pairing, onApproveDevice: trust, advertiseBonjour: false });
    servers.add(server);
    const input = { deviceName: '小明"\\\n&', deviceId: "ios", clientPublicKey: fixture.client };
    const { body } = await http(server, "/pair/request", input);
    const [program, [flag, script, message], options, complete] = native.execFile.mock.calls[0]!;
    expect(program).toBe("/usr/bin/osascript");
    expect(flag).toBe("-e");
    expect(script).not.toContain("小明");
    expect(script).toContain('buttons {"拒绝", "允许"} default button "拒绝" cancel button "拒绝"');
    expect(script).toContain("giving up after 60");
    const dir = mkdtempSync(join(tmpdir(), "pokedeck-dialog-"));
    try {
      // Compile the same AppleScript without opening a real approval dialog.
      execFileSync("/usr/bin/osacompile", ["-o", join(dir, "dialog.scpt"), "-e", script]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(message).toMatch(/^“小明” 请求配对 PokoPop\n\n请确认手机上的核对码为：\d{3} \d{3}/);
    expect(options.timeout).toBe(60_000);
    complete(null, "");
    const status = await http(server, `/pair/status?id=${body.requestId}&token=${body.pollToken}`);
    expect(status.body).toEqual({ status: "rejected" });
    expect(trust).not.toHaveBeenCalled();
    await http(server, "/pair/request", input);
    native.execFile.mock.calls[1]![3](null, "允许\n");
    await Promise.resolve();
    expect(trust).toHaveBeenCalledExactlyOnceWith("ios", {
      role: "admin", clientType: "ios_app", deviceName: "小明",
      adminTokenHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });
});

describe("LAN pairing HTTP", () => {
  it("blocks new requests and refuses an outstanding approval after locking", async () => {
    const core = new DesktopCore(host);
    const { start, poll, promptUser, trust, decide } = setup(core);
    const pending = await start({ clientType: "android_app" });
    core.setPairingLocked(true);
    decide(true);
    expect(await poll(pending.body)).toEqual({ status: "rejected" });
    expect(await start()).toEqual({ status: 403, body: { error: "PAIRING_LOCKED" } });
    expect(promptUser).toHaveBeenCalledOnce();
    expect(trust).not.toHaveBeenCalled();
  });

  it("uses the Windows pairing helper response fields and hidden process options", async () => {
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    const output = new EventEmitter() as EventEmitter & { setEncoding: (encoding: string) => EventEmitter };
    output.setEncoding = () => output;
    const child = Object.assign(new EventEmitter(), {
      stdout: output,
      stdin: Object.assign(new EventEmitter(), { end: vi.fn() }),
      kill: vi.fn(),
    });
    native.spawn.mockReturnValueOnce(child);
    const trust = vi.fn();
    const server = createLanPairingServer({ ...host, pairing, onApproveDevice: trust, advertiseBonjour: false });
    servers.add(server);
    const { body } = await http(server, "/pair/request", {
      deviceName: "Windows Phone", deviceId: "android-win-test", clientPublicKey: fixture.client, clientType: "android_app",
    });
    await vi.waitFor(() => expect(native.spawn).toHaveBeenCalledOnce());
    expect(native.spawn).toHaveBeenCalledWith(expect.any(String), ["prompt-pairing"], expect.objectContaining({ windowsHide: true }));
    expect(JSON.parse(child.stdin.end.mock.calls[0]![0])).toMatchObject({ requestId: body.requestId, deviceName: "Windows Phone", code: expect.stringMatching(/^\d{6}$/) });
    output.emit("data", JSON.stringify({ ok: true, accepted: true }));
    child.emit("close", 0);
    await vi.waitFor(() => expect(trust).toHaveBeenCalledWith("android-win-test", expect.objectContaining({ clientType: "android_app" })));
    expect((await http(server, `/pair/status?id=${body.requestId}&token=${body.pollToken}`)).body.status).toBe("approved");
  });

  it("accepts Android native clients, preserves the iOS default, and rejects unknown client types", async () => {
    const { start, poll, decide, trust } = setup();
    expect((await start({ clientType: "nope" })).status).toBe(400);
    const android = await start({ clientType: "android_app", deviceId: "android-1" });
    decide(true);
    expect(await poll(android.body)).toMatchObject({ status: "approved" });
    expect(trust).toHaveBeenCalledWith("android-1", expect.objectContaining({ clientType: "android_app" }));
  });

  it("exposes only public info, then returns the encrypted pairing fields with adminToken exactly once after approval", async () => {
    const { server, start, poll, client, trust, promptUser, decide } = setup();
    expect(await http(server, "/pair/info")).toEqual({ status: 200, body: { ok: true, ...host, version: 1 } });
    const { status, body } = await start();
    expect(status).toBe(200);
    expect(body).toEqual({
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/), pollToken: expect.stringMatching(/^[a-f0-9]{64}$/),
      hostName: host.hostName, serverPublicKey: expect.any(String), expiresInMs: 60000,
    });
    const serverPub = from64(body.serverPublicKey);
    expect(serverPub.length).toBe(65);
    expect(serverPub[0]).toBe(4);
    const shared = client.computeSecret(serverPub);
    const pubs = Buffer.concat([client.getPublicKey(), serverPub]);
    const digest = createHash("sha256").update("pokedeck-lan-sas-v1").update(pubs).update(shared).digest();
    expect(promptUser.mock.calls[0]![0].code).toBe(String(digest.readUInt32BE(0) % 1_000_000).padStart(6, "0"));
    expect(await poll(body)).toEqual({ status: "pending" });
    expect(trust).not.toHaveBeenCalled();
    decide(true);
    expect(await poll({ ...body, pollToken: "00".repeat(32) })).toEqual({ status: "expired" });
    const results = await Promise.all([poll(body), poll(body)]);
    expect(results.map(r => r.status).sort()).toEqual(["approved", "expired"]);
    expect(trust).toHaveBeenCalledExactlyOnceWith("phone-1", {
      role: "admin", clientType: "ios_app", deviceName: "手机 iPhone",
      adminTokenHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    const approved = results.find(r => r.status === "approved");
    expect(Object.keys(approved).sort()).toEqual(["ciphertext", "iv", "status", "tag"]);
    expect(from64(approved.iv)).toHaveLength(12);
    expect(from64(approved.tag)).toHaveLength(16);
    const key = hkdfSync("sha256", shared, createHash("sha256").update(pubs).digest(), "pokedeck-lan-wrap-v1", 32);
    function open(id: string) {
      const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key), from64(approved.iv));
      decipher.setAAD(Buffer.from(id));
      decipher.setAuthTag(from64(approved.tag));
      return Buffer.concat([decipher.update(from64(approved.ciphertext)), decipher.final()]).toString();
    }
    expect(() => open("wrong-id")).toThrow();
    const opened = JSON.parse(open(body.requestId)) as Record<string, string>;
    expect(opened).toMatchObject(pairing);
    expect(typeof opened.adminToken).toBe("string");
    expect(opened.adminToken!.length).toBeGreaterThanOrEqual(32);
    const storedHash = trust.mock.calls[0]![1].adminTokenHash;
    expect(createHash("sha256").update(opened.adminToken!, "utf8").digest("hex")).toBe(storedHash);
    expect(await poll(body)).toEqual({ status: "expired" });
  });

  it("sanitizes untrusted names, rejects concurrent approval, and fails closed on rejection or errors", async () => {
    const { start, poll, promptUser, trust, decide } = setup();
    const { body } = await start({ deviceName: '小明\n"\\\u202e\u0000 & (say "abc") ' + "机".repeat(99) });
    const name = promptUser.mock.calls[0]![0].deviceName;
    expect(name).toMatch(/^小明 [\p{L} ._()-]+$/u);
    expect(Array.from(name)).toHaveLength(32);
    expect(await start({}, "192.0.2.2")).toEqual({ status: 409, body: { error: "BUSY" } });
    expect(promptUser).toHaveBeenCalledTimes(1);
    decide(false);
    expect(await poll(body)).toEqual({ status: "rejected" });
    promptUser.mockRejectedValueOnce(new Error("prompt failed"));
    expect(await poll((await start()).body)).toEqual({ status: "rejected" });
    expect(trust).not.toHaveBeenCalled();
    trust.mockImplementationOnce(() => { throw new Error("trust failed"); });
    promptUser.mockResolvedValueOnce(true);
    expect(await poll((await start()).body)).toEqual({ status: "rejected" });
  });

  it("authenticates cancellation, aborts the prompt and ignores a stale decision after a new request", async () => {
    const { server, start, poll, decide, promptUser, trust } = setup();
    const { body } = await start();
    const signal = promptUser.mock.calls[0]![0].signal;
    for (const token of ["bad", "ff".repeat(32)]) {
      await http(server, "/pair/cancel", { id: body.requestId, pollToken: token });
      expect(await poll(body)).toEqual({ status: "pending" });
    }
    expect(signal.aborted).toBe(false);
    await http(server, "/pair/cancel", { id: body.requestId, pollToken: body.pollToken });
    expect(signal.aborted).toBe(true);
    expect(await poll(body)).toEqual({ status: "expired" });
    promptUser.mockImplementationOnce(() => new Promise(() => {}));
    const next = await start();
    decide(true);
    expect(await poll(next.body)).toEqual({ status: "pending" });
    expect((await start()).status).toBe(409);
    expect(trust).not.toHaveBeenCalled();
    const closed = once(server, "close");
    server.close();
    await closed;
    servers.delete(server);
    expect(promptUser.mock.calls[1]![0].signal.aborted).toBe(true);
  });

  it("expires pending and unclaimed approvals at 60 seconds, including after sleep", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { start, poll, promptUser, trust, decide } = setup();
    const first = await start();
    vi.advanceTimersByTime(59_999);
    expect(await poll(first.body)).toEqual({ status: "pending" });
    vi.advanceTimersByTime(1);
    expect(promptUser.mock.calls[0]![0].signal.aborted).toBe(true);
    decide(true);
    expect(await poll(first.body)).toEqual({ status: "expired" });
    expect(trust).not.toHaveBeenCalled();
    const second = await start();
    decide(true);
    await Promise.resolve();
    expect(trust).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 60_001);
    expect(await poll(second.body)).toEqual({ status: "expired" });
  });

  it("limits each source IP to six attempts per rolling minute", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { start, promptUser } = setup();
    promptUser.mockResolvedValue(false);
    for (let i = 0; i < 6; i++) expect((await start()).status).toBe(200);
    expect((await start()).status).toBe(429);
    expect((await start({}, "192.0.2.2")).status).toBe(200);
    vi.setSystemTime(Date.now() + 60_000);
    expect((await start()).status).toBe(200);
  });

  it("checks decoded public key format and curve membership before prompting", async () => {
    const { start, promptUser } = setup();
    for (const clientPublicKey of [null, "!", fixture.client + "!", Buffer.alloc(65, 2).toString("base64"),
      Buffer.alloc(64, 4).toString("base64"), Buffer.alloc(65, 4).toString("base64")]) {
      expect((await start({ clientPublicKey })).status).toBe(400);
    }
    expect(promptUser).not.toHaveBeenCalled();
  });

  it("enforces 4096 bytes including UTF-8 and chunked bodies", async () => {
    const { server, request, promptUser } = setup();
    const exact = JSON.stringify({ ...request, deviceName: "手机" });
    const padded = exact + " ".repeat(4096 - Buffer.byteLength(exact));
    for (const chunked of [false, true]) {
      expect((await http(server, "/pair/request", padded + " ", undefined, chunked)).status).toBe(413);
    }
    expect((await http(server, "/pair/request", "not json")).status).toBe(400);
    expect(promptUser).not.toHaveBeenCalled();
    expect((await http(server, "/pair/request", padded)).status).toBe(200);
  });
});

async function directServer() {
  const core = new DesktopCore(host);
  const { roomId, secretKey } = pairing;
  const roomToken = await deriveRoomToken(roomId, secretKey);
  const keys = await deriveDirectionKeys(secretKey, roomId);
  const counts: number[] = [];
  const payload = { ...pairing, relay: "", hostId: host.hostId };
  const server = await startLanPairingServer({
    ...host, core, credentials: { roomId, roomToken, secretKey }, pairing: payload,
    advertiseBonjour: false, promptUser: async () => true,
    onApproveDevice: (id, meta) => core.trust.trust(id, meta),
    snapshotIntervalMs: 1000, onMobileCountChange: count => counts.push(count),
  });
  onTestFinished(() => server.close());
  const url = `ws://127.0.0.1:${server.port}/vpad-lan`;

  const pair = (path: string, body?: object) => new Promise<Record<string, string>>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: server.port, path, method: body ? "POST" : "GET" }, res => {
      let json = "";
      res.on("data", chunk => { json += chunk; });
      res.on("end", () => resolve(JSON.parse(json)));
    });
    req.on("error", reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });

  async function open(deviceId: string, patch = {}, origin = "capacitor://localhost") {
    const socket = new WebSocket(url, { origin });
    await once(socket, "open");
    const closed = once(socket, "close");
    const frames = on(socket, "message", { close: ["close"] });
    const next = async () => {
      const event = await frames.next();
      if (event.done) throw new Error("Connection closed");
      return JSON.parse(event.value[0].toString());
    };
    socket.send(JSON.stringify({ type: "join", role: "mobile", deviceId, roomId, roomToken, ...patch }));
    let seq = 0;
    const sessionNonce = randomSessionNonce();
    const replay = new SessionReplayRegistry();
    const receive = async () => {
      const envelope = await next();
      expect(envelope).toMatchObject({ roomId, direction: "desktop-to-mobile", senderId: core.hostId });
      expect(envelope).not.toHaveProperty("type");
      return decryptEnvelope(envelope, keys["desktop-to-mobile"], replay);
    };
    const encode = (message: ProtocolMessage, senderId = deviceId) => encryptEnvelope(message, {
      roomId, senderId, direction: "mobile-to-desktop", sessionNonce, seq: ++seq, key: keys["mobile-to-desktop"],
    });
    async function send(message: ProtocolMessage) {
      socket.send(JSON.stringify(await encode(message)));
      let reply = await receive();
      while (reply.type === "host.snapshot") reply = await receive();
      return reply;
    }
    return { socket, closed, next, receive, encode, send };
  }
  return { core, server, url, counts, open, pair, payload };
}

describe("LAN direct encrypted WebSocket", () => {
  const health = { type: "admin.request", requestId: "h", action: "host_health" } as const;
  const lock = { ...health, requestId: "l", action: "set_pairing_lock", locked: true } as const;
  const revoke = { ...health, requestId: "r", action: "revoke_device", targetDeviceId: "web" } as const;

  it("upgrades trusted Android WebViews and sends an encrypted snapshot for both localhost schemes", async () => {
    const { core, open } = await directServer();
    core.trust.trust("android", { clientType: "android_app" });
    for (const origin of ["http://localhost", "https://localhost", "http://localhost:1", "https://localhost:65535"]) {
      const phone = await open("android", {}, origin);
      expect(await phone.next()).toMatchObject({ type: "joined" });
      expect(await phone.receive()).toMatchObject({ type: "host.snapshot", capabilities: { lanDirect: true } });
      phone.socket.close();
      await phone.closed;
    }
  });

  it("pairs with an empty relay and an encrypted hostId, then enforces the Mac-approved role and revocation", async () => {
    const { core, server, counts, open, pair, payload } = await directServer();
    const client = createECDH("prime256v1");
    const grant = await pair("/pair/request", {
      deviceId: "app", deviceName: "Phone", clientPublicKey: client.generateKeys("base64"),
    });
    const sealed = await pair(`/pair/status?id=${grant.requestId}&token=${grant.pollToken}`);
    expect(sealed.status).toBe("approved");
    const { wrapKey } = deriveLanKeys(client.getPublicKey(), from64(grant.serverPublicKey!), client.computeSecret(from64(grant.serverPublicKey!)));
    const decipher = createDecipheriv("aes-256-gcm", wrapKey, from64(sealed.iv!));
    decipher.setAAD(Buffer.from(grant.requestId!));
    decipher.setAuthTag(from64(sealed.tag!));
    const opened = JSON.parse(Buffer.concat([decipher.update(from64(sealed.ciphertext!)), decipher.final()]).toString()) as Record<string, string>;
    expect(opened).toMatchObject(payload);
    const adminToken = opened.adminToken!;
    expect(adminToken.length).toBeGreaterThanOrEqual(32);
    expect(core.trust.isAdmin("app")).toBe(true);
    const app = await open("app");
    expect(await app.next()).toMatchObject({ type: "joined", mobileCount: 1 });
    expect(await app.receive()).toMatchObject({
      type: "host.snapshot", capabilities: { transport: "lan", lanDirect: true, callerRole: "admin" },
    });
    core.trust.trust("web", { clientType: "web" });
    const web = await open("web", { callerRole: "admin", clientType: "ios_app" }, "http://127.0.0.1:5173");
    expect(await web.next()).toMatchObject({ type: "joined", mobileCount: 2 });
    expect(await web.receive()).toMatchObject({ capabilities: { callerRole: "member", onlineMobileCount: 2 } });
    expect(await web.send(health)).toMatchObject({
      ok: true, health: { lanDirectReady: true, relayConnected: false, onlineMobileCount: 2 },
    });
    for (const request of [lock, { ...revoke, targetDeviceId: "app" }]) {
      expect(await web.send(request)).toMatchObject({ ok: false, reasonCode: "FORBIDDEN" });
    }
    // Even the admin deviceId fails closed without its paired adminToken.
    expect(await app.send(lock)).toMatchObject({ ok: false, reasonCode: "FORBIDDEN" });
    expect(await app.send({ ...lock, adminToken })).toMatchObject({ ok: true, pairingLocked: true, canManageDevices: true });
    expect(await app.send({ ...revoke, adminToken })).toMatchObject({ ok: true, action: "revoke_device", canManageDevices: true });
    expect((await web.closed)[0]).toBe(1008);
    expect((await (await open("web")).closed)[0]).toBe(1008);
    expect(server.getMobileCount()).toBe(1);
    expect(counts).toEqual([1, 2, 1]);
    app.socket.close();
    await app.closed;
    await vi.waitFor(() => expect(server.getMobileCount()).toBe(0));
  });

  it("rejects unexpected upgrades, invalid joins and untrusted IDs before exposing snapshots", async () => {
    const { core, server, url, open } = await directServer();
    for (const [suffix, origin] of [["?key=invalid", "capacitor://localhost"], ["", "https://example.com"],
      ["", "http://localhost.evil.example:80"], ["", "null"]] as const) {
      const socket = new WebSocket(url + suffix, { origin });
      const [error] = await once(socket, "error");
      expect(error.message).toContain("403");
    }
    core.trust.trust("web");
    for (const patch of [{ roomToken: "bad" }, { roomId: "bad" }, { role: "desktop" }, { deviceId: "untrusted" }]) {
      const phone = await open("web", patch);
      expect((await phone.closed)[0]).toBe(1008);
    }
    expect(server.getMobileCount()).toBe(0);
  });

  it("only polls local windows while a direct phone is online", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { core, server, open } = await directServer();
    const scan = vi.spyOn(core, "snapshot");
    await vi.advanceTimersByTimeAsync(3000);
    expect(scan).not.toHaveBeenCalled();
    core.trust.trust("web");
    const web = await open("web");
    await web.next();
    await web.receive();
    expect(scan).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    expect(scan).toHaveBeenCalledTimes(2);
    server.disconnectDevice("web");
    expect((await web.closed)[0]).toBe(1008);
    expect(server.getMobileCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(3000);
    expect(scan).toHaveBeenCalledTimes(2);
  });

  it("shares replay state between transports and disconnects a relay client revoked over LAN", async () => {
    const { core, open } = await directServer();
    const relay = createRelayServer({ port: 0 });
    await once(relay.server, "listening");
    const relayUrl = relay.address()!;
    const { roomId, secretKey } = pairing;
    const roomToken = await deriveRoomToken(roomId, secretKey);
    core.trust.trust("app", { role: "admin" });
    core.trust.trust("web");
    const daemon = startDesktopDaemon({
      core, relayUrl, pairing: { roomId, roomToken, secretKey, pairingCode: "", createdAt: 0, expiresAt: 0 },
    });
    onTestFinished(async () => { await daemon.close(); await relay.close(); });
    await daemon.ready;
    const app = await open("app");
    await app.next();
    await app.receive();
    const direct = await open("web");
    await direct.next();
    await direct.receive();
    const replay = await direct.encode(health);
    direct.socket.send(JSON.stringify(replay));
    expect(await direct.receive()).toMatchObject({ requestId: "h" });
    direct.socket.close();
    await direct.closed;
    const remote = new WebSocket(relayUrl);
    await once(remote, "open");
    const closed = once(remote, "close");
    const messages = on(remote, "message", { close: ["close"] });
    remote.send(JSON.stringify({ type: "join", roomId, roomToken, deviceId: "web", role: "mobile" }));
    await messages.next();
    await messages.next(); // First snapshot after reconnect
    const handled = vi.spyOn(core, "handle");
    remote.send(JSON.stringify(replay));
    remote.send(JSON.stringify(await direct.encode({ ...health, requestId: "after" })));
    await vi.waitFor(() => expect(handled).toHaveBeenCalledWith(expect.objectContaining({ requestId: "after" }), "web"));
    expect(handled).toHaveBeenCalledOnce();
    expect(await app.send(health)).toMatchObject({ health: { relayConnected: true, lanDirectReady: true, onlineMobileCount: 2 } });
    expect(await app.send(revoke)).toMatchObject({ ok: true });
    expect((await closed)[0]).toBe(1008);
  });

  it("checks sender binding and rejects replay after reconnect, including previously delivered commands", async () => {
    const { core, open } = await directServer();
    core.trust.trust("app", { role: "admin" });
    core.trust.trust("web");
    const web = await open("web", {}, "ionic://localhost");
    await web.next();
    await web.receive();
    const handle = vi.spyOn(core, "handle");
    web.socket.send(JSON.stringify(await web.encode(lock, "app")));
    const packet = await web.encode(health);
    web.socket.send(JSON.stringify(packet));
    expect(await web.receive()).toMatchObject({ requestId: "h", health: { pairingLocked: false } });
    expect(handle).toHaveBeenCalledOnce();
    const replacement = await open("web", {}, "http://localhost:5173");
    expect((await web.closed)[0]).toBe(4001);
    await replacement.next();
    await replacement.receive();
    replacement.socket.send(JSON.stringify(packet));
    expect(await replacement.send({ ...health, requestId: "fresh" })).toMatchObject({ requestId: "fresh" });
    expect(handle).toHaveBeenCalledTimes(2);
  });
});
