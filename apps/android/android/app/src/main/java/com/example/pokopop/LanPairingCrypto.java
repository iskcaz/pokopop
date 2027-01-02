package com.example.pokopop;

import java.math.BigInteger;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.InvalidKeyException;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECFieldFp;
import java.security.spec.ECGenParameterSpec;
import java.security.spec.ECParameterSpec;
import java.security.spec.ECPoint;
import java.security.spec.ECPublicKeySpec;
import java.security.spec.EllipticCurve;
import java.util.Arrays;
import java.util.Locale;
import javax.crypto.Cipher;
import javax.crypto.KeyAgreement;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/** LAN v1. Only the display code and the wrapping key survive the handshake. */
final class LanPairingCrypto {
    private final SecretKeySpec wrapKey;
    final String code;

    static KeyPair generate() throws GeneralSecurityException {
        KeyPairGenerator generator = KeyPairGenerator.getInstance("EC");
        generator.initialize(new ECGenParameterSpec("secp256r1"));
        return generator.generateKeyPair();
    }

    static byte[] encode(KeyPair pair) throws InvalidKeyException {
        ECPoint point = ((ECPublicKey) pair.getPublic()).getW();
        return ByteBuffer.allocate(65).put((byte) 4)
            .put(pad32(point.getAffineX().toByteArray()))
            .put(pad32(point.getAffineY().toByteArray())).array();
    }

    // BigInteger may include a sign byte; some ECDH providers omit leading zeroes.
    private static byte[] pad32(byte[] bytes) throws InvalidKeyException {
        int start = bytes.length == 33 && bytes[0] == 0 ? 1 : 0;
        int length = bytes.length - start;
        if (length < 1 || length > 32) throw new InvalidKeyException();
        byte[] out = new byte[32];
        System.arraycopy(bytes, start, out, 32 - length, length);
        return out;
    }

    private static ECPublicKey decode(byte[] bytes, ECParameterSpec params) throws GeneralSecurityException {
        if (bytes == null || bytes.length != 65 || bytes[0] != 4) throw new InvalidKeyException();
        BigInteger x = new BigInteger(1, Arrays.copyOfRange(bytes, 1, 33));
        BigInteger y = new BigInteger(1, Arrays.copyOfRange(bytes, 33, 65));
        EllipticCurve curve = params.getCurve();
        BigInteger p = ((ECFieldFp) curve.getField()).getP();
        // Reject non-canonical coordinates and off-curve points before calling the platform provider.
        if (x.compareTo(p) >= 0 || y.compareTo(p) >= 0 ||
            !y.multiply(y).mod(p).equals(x.pow(3).add(curve.getA().multiply(x)).add(curve.getB()).mod(p))) {
            throw new InvalidKeyException();
        }
        return (ECPublicKey) KeyFactory.getInstance("EC").generatePublic(
            new ECPublicKeySpec(new ECPoint(x, y), params));
    }

    LanPairingCrypto(KeyPair client, byte[] server) throws GeneralSecurityException {
        byte[] local = encode(client);
        ECPublicKey peer = decode(server, ((ECPublicKey) client.getPublic()).getParams());
        KeyAgreement agreement = KeyAgreement.getInstance("ECDH");
        agreement.init(client.getPrivate());
        agreement.doPhase(peer, true);
        byte[] raw = agreement.generateSecret();
        byte[] shared = null, prk = null, key = null;
        try {
            shared = pad32(raw);
            MessageDigest hash = MessageDigest.getInstance("SHA-256");
            hash.update("pokedeck-lan-sas-v1".getBytes(StandardCharsets.UTF_8));
            hash.update(local);
            hash.update(server);
            long prefix = ByteBuffer.wrap(hash.digest(shared)).getInt() & 0xffffffffL;
            code = String.format(Locale.ROOT, "%06d", prefix % 1_000_000);

            hash.update(local);
            byte[] salt = hash.digest(server);
            // RFC 5869 extract, then a single expand block (L = HashLen = 32).
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(salt, "HmacSHA256"));
            prk = mac.doFinal(shared);
            mac.init(new SecretKeySpec(prk, "HmacSHA256"));
            mac.update("pokedeck-lan-wrap-v1".getBytes(StandardCharsets.UTF_8));
            key = mac.doFinal(new byte[] { 1 });
            wrapKey = new SecretKeySpec(key, "AES");
        } finally {
            Arrays.fill(raw, (byte) 0);
            if (shared != null) Arrays.fill(shared, (byte) 0);
            if (prk != null) Arrays.fill(prk, (byte) 0);
            if (key != null) Arrays.fill(key, (byte) 0);
        }
    }

    byte[] open(String requestId, byte[] iv, byte[] ciphertext, byte[] tag) throws GeneralSecurityException {
        if (iv.length != 12 || tag.length != 16 || ciphertext.length == 0) throw new GeneralSecurityException();
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, wrapKey, new GCMParameterSpec(128, iv));
        cipher.updateAAD(requestId.getBytes(StandardCharsets.UTF_8));
        return cipher.doFinal(ByteBuffer.allocate(ciphertext.length + tag.length).put(ciphertext).put(tag).array());
    }
}
