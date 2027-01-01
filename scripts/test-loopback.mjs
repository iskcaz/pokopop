// Vitest only, in sandboxes without loopback listen permission. Replace just TCP
// with paired streams. Node HTTP, ws handshakes, frames, and application
// timers run unchanged. Only look up ephemeral ports in this worker.
import { Server, Agent } from "node:http";
import net from "node:net";
import { duplexPair } from "node:stream";
import { afterAll } from "vitest";

const servers = new Map();
let nextPort = 49000;
const listen = Server.prototype.listen;
const ownListen = Object.hasOwn(Server.prototype, "listen");
const connect = net.connect;
const createConnection = Agent.prototype.createConnection;

Server.prototype.listen = function (port, host, callback) {
  if (port !== 0 || !["127.0.0.1", "0.0.0.0"].includes(host)) return listen.apply(this, arguments);
  const id = nextPort++;
  servers.set(id, this);
  this.address = () => servers.has(id) ? { address: host, family: "IPv4", port: id } : null;
  this.once("close", () => servers.delete(id));
  if (callback) this.once("listening", callback);
  process.nextTick(() => this.emit("listening"));
  return this;
};

function route(original) {
  return function (options) {
    const server = options?.host === "127.0.0.1" && servers.get(Number(options.port));
    if (!server) return original.apply(this, arguments);
    const [client, peer] = duplexPair();
    for (const socket of [client, peer]) {
      socket.remoteAddress = "127.0.0.1";
      // In-memory streams have no TCP idle timeout, Nagle algorithm or keepalive.
      socket.setTimeout = socket.setNoDelay = socket.setKeepAlive = () => socket;
    }
    client.once("close", () => peer.destroy());
    peer.once("close", () => client.destroy());
    server.emit("connection", peer);
    return client;
  };
}

net.connect = route(connect);
Agent.prototype.createConnection = route(createConnection);
afterAll(() => {
  if (ownListen) Server.prototype.listen = listen;
  else delete Server.prototype.listen;
  net.connect = connect;
  Agent.prototype.createConnection = createConnection;
});
