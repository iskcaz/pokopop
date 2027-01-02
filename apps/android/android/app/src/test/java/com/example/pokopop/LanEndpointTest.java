package com.example.pokopop;

import static org.junit.Assert.*;

import org.junit.Test;

public class LanEndpointTest {
    @Test public void acceptsOnlyNumericPrivatePeerAndBuildsCorrectWebSocketAddress() {
        LanEndpoint ipv4 = LanEndpoint.parse("ABCDEF012345", "192.168.1.20", 43123);
        assertNotNull(ipv4);
        assertEquals("ws://192.168.1.20:43123/vpad-lan", ipv4.webSocketUrl());
        assertEquals("abcdef012345", ipv4.hostId);
        LanEndpoint ula = LanEndpoint.parse("abcdef012345", "fd00::20", 43123);
        assertNotNull(ula);
        assertTrue(ula.webSocketUrl().startsWith("ws://["));
        assertTrue(ula.webSocketUrl().endsWith("]:43123/vpad-lan"));
        assertNull(LanEndpoint.parse("abcdef012345", "8." + "8." + "8." + "8", 43123));
        assertNull(LanEndpoint.parse("abcdef012345", "192.168.1.20", 0));
    }

    @Test public void boundsAndParsesOnlyLengthFramedHttpReplies() throws Exception {
        String body = "{\"status\":\"pending\"}";
        String response = "HTTP/1.1 200 OK\r\nContent-Length: " + body.length() + "\r\nConnection: close\r\n\r\n" + body;
        assertEquals("pending", LanEndpoint.parseResponse(response.getBytes(java.nio.charset.StandardCharsets.US_ASCII)).getString("status"));
        assertThrows(LanEndpoint.InvalidReply.class, () -> LanEndpoint.parseResponse(
            ("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n").getBytes(java.nio.charset.StandardCharsets.US_ASCII)));
        assertThrows(LanEndpoint.InvalidReply.class, () -> LanEndpoint.parseResponse(
            "HTTP/1.1 409 BUSY\r\nContent-Length: 0\r\n\r\n".getBytes(java.nio.charset.StandardCharsets.US_ASCII)));
        assertThrows(LanEndpoint.InvalidReply.class, () -> LanEndpoint.parseResponse(new byte[16 * 1024 + 1]));
    }
}
