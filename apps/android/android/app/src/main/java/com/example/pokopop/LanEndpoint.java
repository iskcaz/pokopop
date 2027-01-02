package com.example.pokopop;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.Inet6Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Proxy;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.concurrent.TimeUnit;
import org.json.JSONException;
import org.json.JSONObject;

/** An immutable, validated numeric peer. Never re-resolve a hostname while a ticket is alive. */
final class LanEndpoint {
    private static final int TIMEOUT_MS = 8_000;
    private static final int MAX_RESPONSE = 16 * 1024;
    final String hostId;
    final InetAddress ip;
    final int port;

    private LanEndpoint(String id, InetAddress address, int port) {
        hostId = id.toLowerCase(Locale.ROOT);
        ip = address;
        this.port = port;
    }

    static LanEndpoint parse(String id, String host, int port) {
        if (!LanNetworkValidator.validHostId(id) || !LanNetworkValidator.validPort(port)) return null;
        InetAddress address = LanNetworkValidator.parsePrivateIp(host);
        return address == null ? null : new LanEndpoint(id, address, port);
    }

    private String authority() {
        String host = ip.getHostAddress();
        return (ip instanceof Inet6Address ? "[" + host + "]" : host) + ":" + port;
    }

    String webSocketUrl() {
        return "ws://" + authority() + "/vpad-lan";
    }

    boolean reachable(int timeoutMs) {
        if (timeoutMs <= 0) return false;
        try (Socket socket = new Socket(Proxy.NO_PROXY)) {
            socket.connect(new InetSocketAddress(ip, port), timeoutMs);
            return true;
        } catch (IOException | SecurityException ignored) {
            return false;
        }
    }

    static final class InvalidReply extends IOException {
        final int status;
        InvalidReply(int status) { this.status = status; }
    }

    // The desktop always sends a small, fixed-length, Connection: close response. A single
    // direct socket avoids redirects, system proxies, cookies, Origin and URL logging.
    JSONObject send(String path, JSONObject body) throws IOException, JSONException {
        byte[] payload = body == null ? new byte[0] : body.toString().getBytes(StandardCharsets.UTF_8);
        if (payload.length > 4096 || path.contains("\r") || path.contains("\n")) throw new InvalidReply(0);
        String headers = (body == null ? "GET " : "POST ") + path + " HTTP/1.1\r\nHost: " + authority()
            + "\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: " + payload.length + "\r\n\r\n";
        long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(TIMEOUT_MS);
        try (Socket socket = new Socket(Proxy.NO_PROXY)) {
            socket.connect(new InetSocketAddress(ip, port), TIMEOUT_MS);
            socket.getOutputStream().write(headers.getBytes(StandardCharsets.US_ASCII));
            socket.getOutputStream().write(payload);
            ByteArrayOutputStream result = new ByteArrayOutputStream();
            byte[] buf = new byte[2048];
            InputStream input = socket.getInputStream();
            while (true) {
                long remaining = TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime());
                if (remaining <= 0) throw new SocketTimeoutException();
                socket.setSoTimeout((int) remaining);
                int n = input.read(buf);
                if (n == -1) break;
                if (result.size() + n > MAX_RESPONSE) throw new InvalidReply(0);
                result.write(buf, 0, n);
            }
            return parseResponse(result.toByteArray());
        }
    }

    static JSONObject parseResponse(byte[] bytes) throws IOException, JSONException {
        if (bytes.length > MAX_RESPONSE) throw new InvalidReply(0);
        String text = new String(bytes, StandardCharsets.ISO_8859_1);
        int separator = text.indexOf("\r\n\r\n");
        if (separator < 0) throw new InvalidReply(0);
        String[] lines = text.substring(0, separator).split("\r\n");
        if (lines.length == 0 || !lines[0].matches("HTTP/1\\.[01] [0-9]{3} .*")) throw new InvalidReply(0);
        int status = Integer.parseInt(lines[0].substring(9, 12));
        if (status != 200) throw new InvalidReply(status);
        int length = -1;
        for (int i = 1; i < lines.length; i++) {
            int colon = lines[i].indexOf(':');
            if (colon <= 0) throw new InvalidReply(0);
            String key = lines[i].substring(0, colon).trim();
            if (key.equalsIgnoreCase("Transfer-Encoding")) throw new InvalidReply(0);
            if (!key.equalsIgnoreCase("Content-Length")) continue;
            String size = lines[i].substring(colon + 1).trim();
            if (length != -1 || !size.matches("[0-9]{1,5}")) throw new InvalidReply(0);
            length = Integer.parseInt(size);
        }
        if (length <= 0 || length != bytes.length - separator - 4) throw new InvalidReply(0);
        return new JSONObject(new String(bytes, separator + 4, length, StandardCharsets.UTF_8));
    }
}
