package com.example.pokopop;

import java.net.Inet6Address;
import java.net.InetAddress;
import java.net.UnknownHostException;

/** Literal addresses only. Never resolve a DNS name or accept an IPv6 zone identifier. */
final class LanNetworkValidator {
    private LanNetworkValidator() {}

    static boolean validPort(int port) {
        return port >= 1 && port <= 65535;
    }

    static boolean validHostId(String id) {
        return id != null && id.matches("[0-9A-Fa-f]{12}");
    }

    static InetAddress parsePrivateIp(String host) {
        if (host == null || host.isEmpty() || host.length() > 39) return null;
        try {
            if (host.contains(":")) {
                if (!host.matches("[fF][cCdD][0-9a-fA-F]{2}:[0-9a-fA-F:]+")) return null;
                InetAddress ip = InetAddress.getByName(host);
                return ip instanceof Inet6Address && (ip.getAddress()[0] & 0xfe) == 0xfc ? ip : null;
            }
            String[] parts = host.split("\\.", -1);
            if (parts.length != 4) return null;
            byte[] bytes = new byte[4];
            for (int i = 0; i < parts.length; i++) {
                if (!parts[i].matches("0|[1-9][0-9]{0,2}")) return null;
                int n = Integer.parseInt(parts[i]);
                if (n > 255) return null;
                bytes[i] = (byte) n;
            }
            int a = bytes[0] & 255, b = bytes[1] & 255;
            if (a == 10 || (a == 172 && b >= 16 && b <= 31) || (a == 192 && b == 168)) {
                return InetAddress.getByAddress(bytes);
            }
        } catch (UnknownHostException ignored) {
            // Malformed IPv6 literal.
        }
        return null;
    }
}
