import * as dgram from "node:dgram";
import { isIPv4 } from "node:net";
import * as os from "node:os";
import type { Socket } from "node:dgram";

export const MDNS_PORT = 5353;
export const MDNS_ADDRESS = "224.0.0.251";
export const MDNS_SERVICE_TYPE = "_pokedeck._tcp.local.";
export const MDNS_ENUMERATION_NAME = "_services._dns-sd._udp.local.";
const IN = 1;
const PTR = 12;
const TXT = 16;
const SRV = 33;
const A = 1;
const ANY = 255;
const UNICAST_RESPONSE = 0x8000;
const RESPONSE_FLAGS = 0x8400;
const DEFAULT_TTL = 4500;

export interface LanDiscoveryOptions { ip: string; port: number; hostId: string; hostName: string; }
export interface MdnsPacketOptions { hostName: string; hostId: string; port: number; ips?: string[]; direct?: boolean; ttl?: number; }
export interface MdnsResponderOptions extends MdnsPacketOptions { socket?: Socket; }
export interface DecodedDnsName { name: string; nextOffset: number; }

function normalizeHostId(value: string): string {
  const hex = String(value).toLowerCase().replace(/[^0-9a-f]/g, "");
  if (hex.length >= 12) return hex.slice(0, 12);
  let out = hex;
  for (let i = 0; out.length < 12; i++) out += ((value.charCodeAt(i % Math.max(1, value.length)) + i) & 0xf).toString(16);
  return out.slice(0, 12).padEnd(12, "0");
}

function normalizeLabel(value: string): string {
  const cleaned = String(value).normalize("NFC").replace(/[\u0000-\u001f\u007f.]/g, "-").trim();
  // Buffer.write never writes a partial UTF-8 character at the DNS label boundary.
  const bytes = Buffer.alloc(63);
  const written = bytes.write(cleaned || "PokoPop", "utf8");
  return bytes.toString("utf8", 0, written);
}

/** Encode a fully-qualified DNS name without compression. */
export function encodeDnsName(value: string): Buffer {
  const name = value.endsWith(".") ? value.slice(0, -1) : value;
  if (!name) return Buffer.from([0]);
  if (Buffer.byteLength(name) + 2 > 255) throw new Error("DNS name too long");
  const chunks: Buffer[] = [];
  for (const raw of name.split(".")) {
    const label = Buffer.from(raw, "utf8");
    if (!label.length || label.length > 63) throw new Error("Invalid DNS label");
    chunks.push(Buffer.from([label.length]), label);
  }
  chunks.push(Buffer.from([0]));
  return Buffer.concat(chunks);
}

/** Decode a DNS name, including RFC 1035 compression pointers. */
export function decodeDnsName(packet: Uint8Array, offset: number): DecodedDnsName {
  if (!Number.isInteger(offset) || offset < 0) throw new Error("Invalid DNS offset");
  const bytes = Buffer.from(packet.buffer, packet.byteOffset, packet.byteLength);
  const labels: string[] = [];
  let cursor = offset;
  let nextOffset = offset;
  let jumped = false;
  const visited = new Set<number>();
  let expandedLength = 1;
  for (;;) {
    if (cursor >= bytes.length) throw new Error("Truncated DNS name");
    const length = bytes[cursor]!;
    if (length === 0) {
      if (!jumped) nextOffset = cursor + 1;
      return { name: labels.length ? `${labels.join(".")}.` : ".", nextOffset };
    }
    if ((length & 0xc0) === 0xc0) {
      if (cursor + 1 >= bytes.length) throw new Error("Truncated DNS pointer");
      const target = ((length & 0x3f) << 8) | bytes[cursor + 1]!;
      if (visited.has(target) || visited.size >= 128) throw new Error("DNS pointer loop");
      visited.add(target);
      if (!jumped) nextOffset = cursor + 2;
      cursor = target;
      jumped = true;
      continue;
    }
    if (length > 63 || cursor + 1 + length > bytes.length) throw new Error("Invalid DNS label");
    expandedLength += 1 + length;
    if (expandedLength > 255) throw new Error("DNS name too long");
    labels.push(bytes.subarray(cursor + 1, cursor + 1 + length).toString("utf8"));
    cursor += 1 + length;
    if (!jumped) nextOffset = cursor;
  }
}

function encodeHeader(answerCount: number): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0); header.writeUInt16BE(RESPONSE_FLAGS, 2);
  header.writeUInt16BE(0, 4); header.writeUInt16BE(answerCount, 6);
  header.writeUInt16BE(0, 8); header.writeUInt16BE(0, 10);
  return header;
}

function record(name: string, type: number, ttl: number, data: Buffer): Buffer {
  const header = Buffer.alloc(10);
  header.writeUInt16BE(type, 0); header.writeUInt16BE(IN, 2);
  header.writeUInt32BE(Math.max(0, ttl) >>> 0, 4); header.writeUInt16BE(data.length, 8);
  return Buffer.concat([encodeDnsName(name), header, data]);
}
function ptrRecord(name: string, target: string, ttl: number) { return record(name, PTR, ttl, encodeDnsName(target)); }
function srvRecord(name: string, hostName: string, port: number, ttl: number) {
  const data = Buffer.alloc(6); data.writeUInt16BE(0, 0); data.writeUInt16BE(0, 2); data.writeUInt16BE(port, 4);
  return record(name, SRV, ttl, Buffer.concat([data, encodeDnsName(hostName)]));
}
function txtRecord(name: string, hostId: string, direct: boolean, ttl: number) {
  const entries = ["ver=1", `hostId=${normalizeHostId(hostId)}`, ...(direct ? ["direct=1"] : [])];
  const data = Buffer.concat(entries.map(entry => { const bytes = Buffer.from(entry, "utf8"); return Buffer.concat([Buffer.from([bytes.length]), bytes]); }));
  return record(name, TXT, ttl, data);
}
function aRecord(name: string, ip: string, ttl: number) {
  if (!isIPv4(ip)) return;
  return record(name, A, ttl, Buffer.from(ip.split(".").map(Number)));
}

/** Build the complete unsolicited mDNS response in memory. */
export function buildMdnsPacket(options: MdnsPacketOptions): Buffer {
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) throw new Error("Invalid LAN port");
  const label = normalizeLabel(options.hostName);
  const instance = `${label}.${MDNS_SERVICE_TYPE}`;
  const target = `${label}.local.`;
  const ttl = options.ttl ?? DEFAULT_TTL;
  const records = [
    ptrRecord(MDNS_ENUMERATION_NAME, MDNS_SERVICE_TYPE, ttl),
    ptrRecord(MDNS_SERVICE_TYPE, instance, ttl),
    srvRecord(instance, target, options.port, ttl),
    txtRecord(instance, options.hostId, options.direct !== false, ttl),
    ...(options.ips ?? getLanIpv4Addresses()).map(ip => aRecord(target, ip, ttl)).filter((value): value is Buffer => value !== undefined),
  ];
  return Buffer.concat([encodeHeader(records.length), ...records]);
}
export function buildGoodbyePacket(options: MdnsPacketOptions): Buffer { return buildMdnsPacket({ ...options, ttl: 0 }); }

function numericIp(ip: string): number { return ip.split(".").reduce((value, part) => value * 256 + Number(part), 0); }
/** Return active RFC-1918 IPv4 addresses in deterministic numeric order. */
export function getLanIpv4Addresses(): string[] {
  const addresses = new Set<string>();
  for (const entries of Object.values(os.networkInterfaces())) for (const entry of entries ?? []) {
    if (entry.internal || entry.family !== "IPv4") continue;
    const parts = entry.address.split(".").map(Number);
    if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) continue;
    if (parts[0] === 10 || (parts[0] === 172 && parts[1]! >= 16 && parts[1]! <= 31) || (parts[0] === 192 && parts[1] === 168)) addresses.add(entry.address);
  }
  return [...addresses].sort((a, b) => numericIp(a) - numericIp(b));
}
/** Create a keyless URI. Only the four explicitly listed discovery fields are emitted. */
export function buildLanDiscoveryUri({ ip, port, hostId, hostName }: LanDiscoveryOptions): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid LAN port");
  return `pokopop://lan?ip=${encodeURIComponent(ip)}&port=${port}&hostId=${encodeURIComponent(hostId)}&name=${encodeURIComponent(hostName)}`;
}

// Match service browsing, instance resolution and host address lookups. A regular
// mDNS question requests multicast, while the QU bit requests a unicast reply.
function readQuery(message: Buffer, hostName: string) {
  if (message.length < 12 || (message.readUInt16BE(2) & 0xf80f) !== 0) return;
  const count = message.readUInt16BE(4);
  if (!count || count > 128) return;
  const label = normalizeLabel(hostName).toLowerCase();
  let offset = 12;
  let matched = false;
  let multicast = false;
  for (let i = 0; i < count; i++) {
    const { name, nextOffset } = decodeDnsName(message, offset);
    offset = nextOffset + 4;
    if (offset > message.length) return;
    const type = message.readUInt16BE(nextOffset);
    const qclass = message.readUInt16BE(nextOffset + 2);
    const network = qclass & ~UNICAST_RESPONSE;
    if (network !== IN && network !== ANY) continue;
    const key = name.toLowerCase();
    const match = ((key === MDNS_SERVICE_TYPE || key === MDNS_ENUMERATION_NAME) && (type === PTR || type === ANY))
      || (key === `${label}.${MDNS_SERVICE_TYPE}` && (type === SRV || type === TXT || type === ANY))
      || (key === `${label}.local.` && (type === A || type === ANY));
    if (!match) continue;
    matched = true;
    if (!(qclass & UNICAST_RESPONSE)) multicast = true;
  }
  return matched ? { multicast, questionsEnd: offset } : undefined;
}

export interface MdnsResponder { start(): void; close(): void; readonly failed: boolean; }

/** A busy/blocked UDP 5353 port must not prevent QR pairing or leave a bound socket behind. */
export function createMdnsResponder(options: MdnsResponderOptions): MdnsResponder {
  const socket = options.socket ?? dgram.createSocket({ type: "udp4", reuseAddr: true });
  let started = false;
  let closed = false;
  let failed = false;
  let closingSocket = false;
  let goodbye: Buffer | undefined;
  let announcement: Buffer;
  let goodbyeTimer: NodeJS.Timeout | undefined;

  function closeSocket() {
    if (closingSocket) return;
    closingSocket = true;
    clearTimeout(goodbyeTimer);
    socket.off("message", onMessage);
    try { socket.close(); } catch { /* bind never completed */ }
  }

  function onError() {
    if (!closed) {
      failed = closed = true;
      console.warn("[PokoPop] mDNS 不可用，仍可扫码配对。");
    }
    closeSocket();
  }

  function send(packet: Buffer, destination?: dgram.RemoteInfo) {
    try {
      socket.send(packet, destination?.port ?? MDNS_PORT, destination?.address ?? MDNS_ADDRESS, error => {
        if (error && !closed) onError();
      });
    } catch { onError(); }
  }

  function onMessage(message: Buffer, source: dgram.RemoteInfo) {
    if (closed) return;
    try {
      const query = readQuery(message, options.hostName);
      if (!query) return;
      if (source.port !== MDNS_PORT) {
        // RFC 6762 §6.7. Legacy DNS clients require the original ID, question
        // section and a short TTL. Never copy known answers or other records.
        const reply = buildMdnsPacket({ ...options, ttl: 10 });
        message.copy(reply, 0, 0, 2);
        message.copy(reply, 4, 4, 6);
        send(Buffer.concat([reply.subarray(0, 12), message.subarray(12, query.questionsEnd), reply.subarray(12)]), source);
      } else {
        send(announcement, query.multicast ? undefined : source);
      }
    } catch { /* Ignore invalid or truncated DNS queries. */ }
  }

  function start() {
    if (started || closed) return;
    started = true;
    socket.on("error", onError);
    socket.once("close", () => socket.off("error", onError));
    try {
      socket.bind(MDNS_PORT, "0.0.0.0", () => {
        if (closed) return;
        try {
          // These operations require a bound UDP handle on Windows.
          socket.setTTL(255);
          socket.setMulticastTTL(255);
          socket.setMulticastLoopback(true);
          socket.addMembership(MDNS_ADDRESS);
          const details = { ...options, ips: options.ips ?? getLanIpv4Addresses() };
          announcement = buildMdnsPacket(details);
          goodbye = buildGoodbyePacket(details);
          socket.on("message", onMessage);
          send(announcement);
        } catch { onError(); }
      });
    } catch { onError(); }
  }

  function close() {
    if (closed) return;
    closed = true;
    if (!goodbye) return closeSocket();
    // Closing a dgram socket immediately can cancel its pending send.
    goodbyeTimer = setTimeout(closeSocket, 250).unref();
    try { socket.send(goodbye, MDNS_PORT, MDNS_ADDRESS, closeSocket); }
    catch { closeSocket(); }
  }

  return { start, close, get failed() { return failed; } };
}

export function startMdnsResponder(options: MdnsResponderOptions): MdnsResponder {
  const responder = createMdnsResponder(options);
  responder.start();
  return responder;
}
