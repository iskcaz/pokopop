import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRelayServer } from "../apps/relay/dist/index.js";
import { DesktopCore, MockDesktopInjector, HookStateMachine } from "../apps/desktop/dist/index.js";
import {
  deriveDirectionKeys,
  deriveRoomToken,
  encryptEnvelope,
  decryptEnvelope,
  ReplayGuard,
  randomSessionNonce,
} from "../packages/protocol/dist/index.js";

const open = (ws) => new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
const message = (ws) =>
  new Promise((resolve) => ws.once("message", (data) => resolve(JSON.parse(data.toString("utf8")))));

const key = new Uint8Array(randomBytes(32));
const roomId = "smoke-room";
const token = await deriveRoomToken(roomId, key);
const keys = await deriveDirectionKeys(key, roomId);
const nonce = randomSessionNonce();

const canBind = await new Promise((resolve) => {
  const probe = createServer();
  probe.once("error", () => resolve(false));
  probe.listen(0, "127.0.0.1", () => probe.close(() => resolve(true)));
});

let desktop;
let mobile;
let relay;

const outbound = await encryptEnvelope(
  { type: "host.ping", ts: Date.now(), role: "desktop" },
  { roomId, direction: "desktop-to-mobile", senderId: "desktop-1", sessionNonce: nonce, seq: 1, key: keys["desktop-to-mobile"] },
);

let received = outbound;
if (canBind) {
  const wsMod = await import("../apps/relay/node_modules/ws/index.js");
  const WS = wsMod.WebSocket ?? wsMod.default;
  relay = createRelayServer({ port: 0, rateLimitPerSecond: 20 });
  await new Promise((resolve) => relay.server.once("listening", resolve));
  const port = relay.server.address().port;
  desktop = new WS(`ws://127.0.0.1:${port}`);
  mobile = new WS(`ws://127.0.0.1:${port}`);
  await Promise.all([open(desktop), open(mobile)]);
  desktop.send(JSON.stringify({ type: "join", roomId, roomToken: token, role: "desktop", deviceId: "desktop-1" }));
  mobile.send(JSON.stringify({ type: "join", roomId, roomToken: token, role: "mobile", deviceId: "mobile-1" }));
  await Promise.all([message(desktop), message(mobile)]);
  const inbound = message(mobile);
  desktop.send(JSON.stringify(outbound));
  received = await inbound;
} else {
  console.log("E2E note: sandbox denies loopback listen, exercised relay-compatible opaque envelope path in-process");
}

const guard = new ReplayGuard();
if ((await decryptEnvelope(received, keys["desktop-to-mobile"], guard)).type !== "host.ping") {
  throw new Error("E2EE host.ping failed");
}
try {
  await decryptEnvelope(received, keys["desktop-to-mobile"], guard);
  throw new Error("replay accepted");
} catch (error) {
  if (error.message === "replay accepted") throw error;
}
const forgedHigh = { ...received, seq: 9999 };
await decryptEnvelope(forgedHigh, keys["desktop-to-mobile"], guard).then(
  () => { throw new Error("forged high seq accepted"); },
  () => undefined,
);
const seq2 = await encryptEnvelope(
  { type: "host.ping", ts: Date.now(), role: "desktop", pong: true },
  { roomId, direction: "desktop-to-mobile", senderId: "desktop-1", sessionNonce: nonce, seq: 2, key: keys["desktop-to-mobile"] },
);
if ((await decryptEnvelope(seq2, keys["desktop-to-mobile"], guard)).type !== "host.ping") {
  throw new Error("seq=2 rejected after forged high-seq packet");
}

// Build a tiny in-memory-on-disk Codex state fixture for this smoke run. The
// public repository does not need to ship a historical binary SQLite database.
const fixturesRoot = await mkdtemp(join(tmpdir(), "vpad-e2e-fixtures-"));
const project = join(fixturesRoot, "claude-projects", "demo");
await mkdir(project, { recursive: true });
await writeFile(join(project, "demo.jsonl"), JSON.stringify({
  type: "user", sessionId: "demo", message: {content: "Synthetic Claude task"},
}) + "\n");
await mkdir(join(fixturesRoot, "codex-state"), { recursive: true });
const db = new DatabaseSync(join(fixturesRoot, "codex-state", "state_5.sqlite"));
db.exec("CREATE TABLE threads (id TEXT, title TEXT, updated_at_ms INTEGER, archived INTEGER, cwd TEXT)");
const insertThread = db.prepare("INSERT INTO threads (id, title, updated_at_ms, archived, cwd) VALUES (?, ?, ?, ?, ?)");
insertThread.run("e2e-thread-a", "Synthetic E2E task A", Date.now(), 0, fixturesRoot);
insertThread.run("e2e-thread-b", "Synthetic E2E task B", Date.now() - 1000, 0, fixturesRoot);
db.close();
const injector = new MockDesktopInjector();
const core = new DesktopCore({ fixturesRoot, injector });
const device = "trusted-mobile";
core.trust.trust(device);

const snapshot = await core.snapshot();
if (snapshot.type !== "host.snapshot" || snapshot.agents.every((agent) => agent.tasks.length === 0)) {
  throw new Error("snapshot discovery failed");
}
const firstTask = snapshot.agents[0].tasks[0];
const okAck = await core.handle(
  { type: "task.send", messageId: "m-ok", taskId: firstTask.taskId, agentBrand: firstTask.agentBrand, text: "hello", autoSubmit: true },
  device,
);
if (okAck?.type !== "delivery.ack" || !okAck.ok) throw new Error("normal delivery failed");

injector.mode = "secure";
const secureAck = await core.handle(
  { type: "task.send", messageId: "m-secure", taskId: firstTask.taskId, agentBrand: firstTask.agentBrand, text: "secret", autoSubmit: false },
  device,
);
if (secureAck?.reasonCode !== "SECURE_INPUT_ACTIVE") throw new Error("secure input was not blocked");

injector.mode = "not-editable";
const editableAck = await core.handle(
  { type: "task.send", messageId: "m-focus", taskId: firstTask.taskId, agentBrand: firstTask.agentBrand, text: "x", autoSubmit: true },
  device,
);
if (editableAck?.reasonCode !== "NOT_EDITABLE_FOCUS") throw new Error("non-editable focus was not blocked");

const machine = new HookStateMachine();
machine.observe({ hook_event_name: "PreToolUse" });
machine.heartbeat(Date.now());
if (machine.shouldFailOpen(Date.now() + 4999)) throw new Error("fail-open too early");
if (!machine.shouldFailOpen(Date.now() + 5001)) throw new Error("5s fail-open missing");

if (desktop) desktop.close();
if (mobile) mobile.close();
if (relay) await relay.close();
await rm(fixturesRoot, { recursive: true, force: true });
console.log(
  `E2E smoke passed (${canBind ? "real loopback WS" : "in-process"}): E2EE, anti-DoS replay guard, snapshot discovery, delivery ACKs, focus/security gates, and 5s Fail-Open`,
);
