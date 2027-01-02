import { describe, expect, it } from "vitest";
import { allowedOrigin } from "./lan-direct.js";

describe("LAN direct origin allow-list", () => {
  it("accepts Capacitor localhost origins with or without a valid port", () => {
    for (const origin of [
      "http://localhost",
      "https://localhost",
      "http://localhost:1",
      "https://localhost:65535",
      "http://127.0.0.1:1",
      "http://127.0.0.1:65535",
      "capacitor://localhost",
      "ionic://localhost",
    ]) {
      expect(allowedOrigin(origin), origin).toBe(true);
    }
  });

  it("rejects spoofed, malformed and out-of-range origins", () => {
    for (const origin of [
      "http://localhost:0",
      "https://localhost:00443",
      "http://localhost:",
      "http://localhost:123456",
      "https://localhost:443@evil.example",
      "https://localhost:65535/path",
      "http://localhost:80, https://localhost",
      "http://127.0.0.1",
      "https://localhost:65536",
      "http://localhost:99999",
      "http://localhost.evil.example",
      "http://localhost@evil.example",
      "http://evil.example@localhost",
      "http://localhost/path",
      "http://localhost/",
      "http://localhost?x=1",
      "http://localhost#fragment",
      "http://LOCALHOST",
      "http://[::1]:1234",
      "https://127.0.0.1:1234",
      "file://localhost",
      "null",
      "",
    ]) {
      expect(allowedOrigin(origin), origin).toBe(false);
    }
    expect(allowedOrigin(undefined)).toBe(true);
  });
});
