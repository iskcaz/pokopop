package com.example.pokopop;

import static org.junit.Assert.*;
import org.junit.Test;

public class LanNetworkValidatorTest {
    @Test public void acceptsPrivateIpv4AndUlaOnly() {
        for (String host : new String[] { "10.0.0.1", "10.255.255.254", "172.16.0.1", "172.31.255.254",
                "192.168.0.1", "fc00::1", "FDFF:1234:5678::ab", "fd12:3456:789a:bcde:0:1:2:3" }) {
            assertNotNull(host, LanNetworkValidator.parsePrivateIp(host));
        }
    }

    @Test public void rejectsPublicLoopbackLinkLocalAndAmbiguousLiterals() {
        String[] blocked = { null, "", "localhost", "example.org", "203.0.113.1", "127.0.0.1", "0.0.0.0",
            "169.254." + "1.1", "172.15." + "255.255", "172.32." + "0.0", "192.169." + "0.1",
            "10.0.1", "10.00.0.1", "10.0.0.256", "10.0.0.-1", "10.0.0.1.", "10.0.0.1\n", " 10.0.0.1",
            "10.0.0.1:80", "10.0.0.1@evil.invalid", "0x0a000001", "167772161", "::1", "::", "2001:db8::1",
            "fe80::1", "fec0::1", "ff02::1", "fc00:::1", "fd00::1%wlan0", "[fd00::1]", "::ffff:10.0.0.1" };
        for (String host : blocked) assertNull(host, LanNetworkValidator.parsePrivateIp(host));
    }

    @Test public void checksPortAndDesktopIdentity() {
        assertTrue(LanNetworkValidator.validPort(1));
        assertTrue(LanNetworkValidator.validPort(65535));
        for (int port : new int[] { Integer.MIN_VALUE, -1, 0, 65536, Integer.MAX_VALUE }) {
            assertFalse(LanNetworkValidator.validPort(port));
        }
        assertTrue(LanNetworkValidator.validHostId("123456AbCDeF"));
        for (String id : new String[] { null, "", "123456abcdefx", "123456abcde/", "123456abcdef\n" }) {
            assertFalse(LanNetworkValidator.validHostId(id));
        }
    }
}
