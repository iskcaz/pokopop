#!/usr/bin/env node
/**
 * Minimal standalone WebSocket relay server for production deployment (Docker/systemd).
 * Strictly opaque ciphertext forwarder; never inspects or logs message payloads.
 */
import { createRelayServer } from "../apps/relay/dist/index.js";

const host = process.env.VPAD_RELAY_HOST || "0.0.0.0";
const port = Number(process.env.VPAD_RELAY_PORT || 8787);

function limit(name) {
  const value = process.env[name];
  if (!value) return undefined;
  const count = Number(value);
  if (!Number.isSafeInteger(count) || count < 1) throw new Error(`${name} must be a positive integer`);
  return count;
}

const relay = createRelayServer({
  host,
  port,
  trustProxy: process.env.VPAD_TRUST_PROXY === "true",
  maxRooms: limit("VPAD_MAX_ROOMS"),
  maxConnections: limit("VPAD_MAX_CONNECTIONS"),
  maxConnectionsPerIp: limit("VPAD_MAX_CONNECTIONS_PER_IP"),
});
relay.server.once("listening", () => {
  console.log(`[PokoPop relay] listening on ${host}:${port}`);
});

const shutdown = async () => {
  await relay.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
