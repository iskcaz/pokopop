import type { Socket } from "node:dgram";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MDNS_ADDRESS,
  MDNS_ENUMERATION_NAME,
  MDNS_PORT,
  MDNS_SERVICE_TYPE,
  buildGoodbyePacket,
  buildLanDiscoveryUri,
  buildMdnsPacket,
  createMdnsResponder,
  decodeDnsName,
  encodeDnsName,
} from "./mdns.js";

function records(packet: Buffer) {
  const answerCount = packet.readUInt16BE(6);
  let offset = 12;
  const result: Array<{ name: string; type: number; ttl: number; data: Buffer }> = [];
  for (let i = 0; i < answerCount; i += 1) {
    const decoded = decodeDnsName(packet, offset);
    const type = packet.readUInt16BE(decoded.nextOffset);
    const ttl = packet.readUInt32BE(decoded.nextOffset + 4);
    const length = packet.readUInt16BE(decoded.nextOffset + 8);
    const start = decoded.nextOffset + 10;
    result.push({ name: decoded.name, type, ttl, data: packet.subarray(start, start + length) });
    offset = start + length;
  }
  return result;
}

describe("PokoPop mDNS discovery", () => {
  it("truncates long UTF-8 instance labels without splitting a code point", () => {
    const hostName = "家".repeat(20) + "🖥继续";
    const packet = buildMdnsPacket({ hostName, hostId: "123456789abc", port: 1234, ips: [] });
    const service = records(packet)[1]!;
    expect(decodeDnsName(service.data, 0).name).toBe("家".repeat(20) + "." + MDNS_SERVICE_TYPE);
    expect(service.data[0]).toBe(60);
  });

  it("rejects malformed DNS labels, truncated pointers and cyclic names", () => {
    expect(() => encodeDnsName("x".repeat(64))).toThrow();
    expect(() => encodeDnsName("a..b")).toThrow();
    expect(() => encodeDnsName(("x".repeat(63) + ".").repeat(4))).toThrow();
    for (const bytes of [[0xc0], [0xc0, 0], [0xc0, 2, 0xc0, 0], [0x40, 0], [4, 65, 66]]) {
      expect(() => decodeDnsName(Buffer.from(bytes), 0)).toThrow();
    }
  });

  it("encodes and decodes fully-qualified and compressed DNS names", () => {
    const encoded = encodeDnsName("PokoPop._pokedeck._tcp.local.");
    expect(decodeDnsName(encoded, 0)).toEqual({
      name: "PokoPop._pokedeck._tcp.local.",
      nextOffset: encoded.length,
    });

    const packet = Buffer.concat([Buffer.from([3, 0x63, 0x6f, 0x6d, 0]), Buffer.from([0xc0, 0])]);
    expect(decodeDnsName(packet, 0)).toEqual({ name: "com.", nextOffset: 5 });
    expect(decodeDnsName(packet, 5)).toEqual({ name: "com.", nextOffset: 7 });
  });

  it("publishes only the keyless discovery records and required TXT fields", () => {
    const packet = buildMdnsPacket({
      hostName: "我的电脑.secret",
      hostId: "ABCDEF0123456789",
      port: 43123,
      ips: ["192.168.1.20"],
    });
    expect(packet.readUInt16BE(2)).toBe(0x8400);
    const answer = records(packet);
    expect(answer).toHaveLength(5);
    expect(answer[0]).toMatchObject({ name: MDNS_ENUMERATION_NAME, type: 12 });
    expect(answer[1]).toMatchObject({ name: MDNS_SERVICE_TYPE, type: 12 });
    const srv = answer.find(record => record.type === 33)!;
    expect(srv.data.readUInt16BE(4)).toBe(43123);
    const txt = answer.find(record => record.type === 16)!;
    expect(txt.data.toString("utf8")).toContain("ver=1");
    expect(txt.data.toString("utf8")).toContain("hostId=abcdef012345");
    expect(txt.data.toString("utf8")).toContain("direct=1");
    expect(txt.data.toString("utf8")).not.toContain("secret");
    expect(answer.find(record => record.type === 1)!.data).toEqual(Buffer.from([192, 168, 1, 20]));
  });

  it("can omit direct advertising and emits zero-TTL goodbye packets", () => {
    const packet = buildMdnsPacket({ hostName: "PokoPop", hostId: "123456789abc", port: 1234, ips: [], direct: false });
    const txt = records(packet).find(record => record.type === 16)!;
    expect(txt.data.toString("utf8")).not.toContain("direct=1");
    expect(records(buildGoodbyePacket({ hostName: "PokoPop", hostId: "123456789abc", port: 1234, ips: [] }))
      .every(record => record.ttl === 0)).toBe(true);
  });

  it("builds a URI with exactly the four public LAN fields", () => {
    const uri = buildLanDiscoveryUri({ ip: "192.168.1.20", port: 43123, hostId: "abcdef012345", hostName: "我的电脑" });
    expect(uri).toBe("pokopop://lan?ip=192.168.1.20&port=43123&hostId=abcdef012345&name=%E6%88%91%E7%9A%84%E7%94%B5%E8%84%91");
    expect(uri).not.toMatch(/secret|token|key/i);
    expect(() => buildLanDiscoveryUri({ ip: "192.168.1.20", port: 0, hostId: "id", hostName: "host" })).toThrow("Invalid LAN port");
    expect(() => buildLanDiscoveryUri({ ip: "192.168.1.20", port: 65536, hostId: "id", hostName: "host" })).toThrow("Invalid LAN port");
  });
});

const client = { address: "192.168.1.42", port: MDNS_PORT };
const details = { hostName: "PokoPop", hostId: "0123456789ab", port: 24680, ips: ["192.168.1.3"] };
const query = (name: string, type = 12, qclass = 1) => {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(1, 4);
  const fields = Buffer.alloc(4);
  fields.writeUInt16BE(type);
  fields.writeUInt16BE(qclass, 2);
  return Buffer.concat([header, encodeDnsName(name), fields]);
};

class FakeSocket extends EventEmitter {
  bind = vi.fn((_port: number, _address: string, ready: () => void) => this.once("listening", ready));
  setTTL = vi.fn();
  setMulticastTTL = vi.fn();
  setMulticastLoopback = vi.fn();
  addMembership = vi.fn();
  send = vi.fn((_packet: Buffer, _port: number, _address: string, done: (error: Error | null) => void) => done(null));
  close = vi.fn(() => this.emit("close"));
}

function setup() {
  const socket = new FakeSocket();
  const responder = createMdnsResponder({ ...details, socket: socket as unknown as Socket });
  responder.start();
  return { responder, socket };
}

describe("mDNS responder socket lifecycle", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("binds and joins multicast once, then drains the zero-TTL goodbye before closing", () => {
    const { responder, socket } = setup();
    responder.start();
    expect(socket.bind).toHaveBeenCalledExactlyOnceWith(5353, "0.0.0.0", expect.any(Function));
    expect(socket.setMulticastTTL).not.toHaveBeenCalled();
    expect(socket.addMembership).not.toHaveBeenCalled();
    expect(socket.send).not.toHaveBeenCalled();
    socket.emit("listening");
    expect(socket.setMulticastTTL).toHaveBeenCalledWith(255);
    expect(socket.addMembership).toHaveBeenCalledWith(MDNS_ADDRESS);
    expect(socket.addMembership).toHaveBeenCalledBefore(socket.send);
    expect(socket.send).toHaveBeenCalledExactlyOnceWith(buildMdnsPacket(details), MDNS_PORT, MDNS_ADDRESS, expect.any(Function));
    socket.send.mockImplementationOnce(() => {});
    responder.close();
    responder.close();
    socket.emit("message", query(MDNS_SERVICE_TYPE), client);
    expect(socket.send).toHaveBeenCalledTimes(2);
    expect(socket.close).not.toHaveBeenCalled();
    const [packet, port, address, sent] = socket.send.mock.calls[1]!;
    expect([packet, port, address]).toEqual([buildGoodbyePacket(details), MDNS_PORT, MDNS_ADDRESS]);
    sent(null);
    expect(socket.close).toHaveBeenCalledTimes(1);
    expect(socket.listenerCount("message")).toBe(0);
    expect(socket.listenerCount("error")).toBe(0);
    expect(responder.failed).toBe(false);
  });

  it("answers browse, resolve and host queries, routing QU and legacy questions to their source", () => {
    const { responder, socket } = setup();
    socket.emit("listening");
    socket.send.mockClear();
    for (const packet of [
      query(MDNS_ENUMERATION_NAME), query(MDNS_SERVICE_TYPE.toUpperCase()), query(MDNS_SERVICE_TYPE, 255),
      query("PokoPop." + MDNS_SERVICE_TYPE, 33), query("PokoPop." + MDNS_SERVICE_TYPE, 16), query("pokopop.local.", 1),
    ]) socket.emit("message", packet, client);
    expect(socket.send).toHaveBeenCalledTimes(6);
    for (const [packet, port, address] of socket.send.mock.calls) {
      expect([packet, port, address]).toEqual([buildMdnsPacket(details), MDNS_PORT, MDNS_ADDRESS]);
    }
    socket.emit("message", query(MDNS_SERVICE_TYPE, 12, 0x8001), client);
    expect(socket.send).toHaveBeenLastCalledWith(buildMdnsPacket(details), client.port, client.address, expect.any(Function));

    const legacy = query(MDNS_SERVICE_TYPE);
    legacy.writeUInt16BE(12345);
    socket.emit("message", legacy, { ...client, port: 50000 });
    const [reply, port, address] = socket.send.mock.calls[7]!;
    expect([reply.readUInt16BE(0), reply.readUInt16BE(4), port, address]).toEqual([12345, 1, 50000, client.address]);
    expect(reply.subarray(12, legacy.length)).toEqual(legacy.subarray(12));
    expect(reply.subarray(legacy.length)).toEqual(buildMdnsPacket({ ...details, ttl: 10 }).subarray(12));
    responder.close();
  });

  it("ignores responses, unrelated records, malformed and truncated queries", () => {
    const { responder, socket } = setup();
    socket.emit("listening");
    socket.send.mockClear();
    const response = query(MDNS_SERVICE_TYPE);
    response.writeUInt16BE(0x8400, 2);
    const loop = query(MDNS_SERVICE_TYPE);
    loop.writeUInt16BE(0xc00c, 12);
    const partial = query(MDNS_SERVICE_TYPE);
    partial.writeUInt16BE(2, 4);
    for (const packet of [
      response, loop, partial, query(MDNS_SERVICE_TYPE).subarray(0, -1), Buffer.alloc(1),
      query(MDNS_SERVICE_TYPE, 1), query(MDNS_SERVICE_TYPE, 12, 3), query("other.local.", 255), query(".", 255),
    ]) socket.emit("message", packet, client);
    expect(socket.send).not.toHaveBeenCalled();
    expect(responder.failed).toBe(false);
    responder.close();
  });

  it.each(["bind", "join", "send"])("releases the socket on %s failure without logging error details", stage => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { responder, socket } = setup();
    const failure = new Error("private details");
    if (stage === "bind") socket.emit("error", failure);
    if (stage === "join") socket.addMembership.mockImplementationOnce(() => { throw failure; });
    if (stage === "send") socket.send.mockImplementationOnce((_bytes, _port, _host, done) => done(failure));
    socket.emit("listening");
    expect(responder.failed).toBe(true);
    responder.close();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.flat().join(" ")).not.toContain("private details");
    expect(socket.close).toHaveBeenCalledTimes(1);
    expect(socket.listenerCount("message")).toBe(0);
  });

  it("handles early shutdown and bounds the delay when the goodbye callback never fires", () => {
    const pending = setup();
    pending.responder.close();
    pending.socket.emit("listening");
    expect(pending.socket.send).not.toHaveBeenCalled();
    expect(pending.socket.close).toHaveBeenCalledTimes(1);
    vi.useFakeTimers();
    const { responder, socket } = setup();
    socket.emit("listening");
    socket.send.mockImplementationOnce(() => {});
    responder.close();
    vi.advanceTimersByTime(250);
    expect(socket.close).toHaveBeenCalledTimes(1);
  });
});
