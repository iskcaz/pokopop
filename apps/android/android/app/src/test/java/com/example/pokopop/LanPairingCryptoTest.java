package com.example.pokopop;

import static org.junit.Assert.*;

import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.AlgorithmParameters;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.spec.ECGenParameterSpec;
import java.security.spec.ECParameterSpec;
import java.security.spec.ECPrivateKeySpec;
import java.security.spec.ECPublicKeySpec;
import java.util.Arrays;
import java.util.Base64;
import org.junit.Test;

public class LanPairingCryptoTest {
    // apps/desktop/src/lan-pairing.test.ts and the iOS CryptoKit test share these bytes.
    private static final String CLIENT = "BGsX0fLhLEJH+Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT+NC4v4af5uO5+tKfA+eFivOM1drMV7Oy7ZAaDe/UfU=";
    private static final String SERVER = "BDjYb6VbT9FYbF8F+ues/E02y9z3+mISkzkkb2nEMA5OP5O4Wkq9Dyd/9qaJCecCLvi5/LuR2Ju3n5MNwP9p5Hs=";
    private static final String ID = "12345678-1234-4123-8123-123456789abc";
    private static final String IV = "AAECAwQFBgcICQoL";
    private static final String SEALED = "DcxxTxGw1TXzufmUeMuACsMUj9TJIlEfLTVPkZkF5+v4tPQHAcJBobkF5oxKpSieL0/PjwJgpBi+wRJUao9ZOK5VcvdWKpcj4j0DlC/RKsclpz6sLBnjdKfEA7eb40JLuLlB0GyEIcJ0UssK4teg2xE8unkHLkKzviYUWP8u57DyVJTLU3N9mJS6Ydo7nernoS9H+w==";
    private static final String TAG = "T6sKg9v4mTbEl+1rb5YGYQ==";

    private static byte[] b64(String input) {
        return Base64.getDecoder().decode(input);
    }

    private static KeyPair client() throws GeneralSecurityException {
        AlgorithmParameters ec = AlgorithmParameters.getInstance("EC");
        ec.init(new ECGenParameterSpec("secp256r1"));
        ECParameterSpec params = ec.getParameterSpec(ECParameterSpec.class);
        KeyFactory keys = KeyFactory.getInstance("EC");
        return new KeyPair(keys.generatePublic(new ECPublicKeySpec(params.getGenerator(), params)),
            keys.generatePrivate(new ECPrivateKeySpec(BigInteger.ONE, params)));
    }

    @Test public void matchesDesktopAndCryptoKitIncludingLeadingZero() throws Exception {
        KeyPair client = client();
        assertArrayEquals(b64(CLIENT), LanPairingCrypto.encode(client));
        LanPairingCrypto crypto = new LanPairingCrypto(client, b64(SERVER));
        assertEquals("060145", crypto.code);
        byte[] secret = new byte[32];
        Arrays.fill(secret, (byte) 7);
        String expected = "{\"roomId\":\"room-test\",\"secretKey\":\"" + Base64.getEncoder().encodeToString(secret)
            + "\",\"relay\":\"wss://relay.example\",\"pageUrl\":\"https://example.org/pad/\"}";
        assertArrayEquals(expected.getBytes(StandardCharsets.UTF_8),
            crypto.open(ID, b64(IV), b64(SEALED), b64(TAG)));
    }

    @Test public void rejectsTamperingAndWrongLengths() throws Exception {
        LanPairingCrypto crypto = new LanPairingCrypto(client(), b64(SERVER));
        byte[] body = b64(SEALED), tag = b64(TAG), iv = b64(IV);
        body[9] ^= 1;
        assertThrows(GeneralSecurityException.class, () -> crypto.open(ID, iv, body, tag));
        assertThrows(GeneralSecurityException.class, () -> crypto.open(ID + "x", iv, b64(SEALED), tag));
        tag[3] ^= 1;
        assertThrows(GeneralSecurityException.class, () -> crypto.open(ID, iv, b64(SEALED), tag));
        assertThrows(GeneralSecurityException.class, () -> crypto.open(ID, new byte[11], b64(SEALED), b64(TAG)));
        assertThrows(GeneralSecurityException.class, () -> crypto.open(ID, iv, b64(SEALED), Arrays.copyOf(b64(TAG), 12)));
    }

    @Test public void rejectsBadPointsAndCompressedOrTruncatedKeys() throws Exception {
        KeyPair client = LanPairingCrypto.generate();
        assertEquals(65, LanPairingCrypto.encode(client).length);
        byte[] compressed = b64(SERVER), offCurve = b64(SERVER), outsideField = b64(SERVER);
        compressed[0] = 2;
        offCurve[64] ^= 1;
        Arrays.fill(outsideField, 1, 33, (byte) 0xff);
        for (byte[] input : new byte[][] { null, new byte[0], new byte[65], compressed, offCurve,
                outsideField, Arrays.copyOf(compressed, 33), Arrays.copyOf(b64(SERVER), 64) }) {
            assertThrows(GeneralSecurityException.class, () -> new LanPairingCrypto(client, input));
        }
    }
}
