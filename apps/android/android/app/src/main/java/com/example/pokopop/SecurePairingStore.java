package com.example.pokopop;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.security.keystore.KeyInfo;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.security.KeyFactory;
import java.util.Arrays;
import java.util.Base64;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONException;
import org.json.JSONObject;

/** Accessed on the storage executor. No fallback key or plaintext copy in WebView storage. */
final class SecurePairingStore {
    private static final String PROVIDER = "AndroidKeyStore";
    private static final String ALIAS = "com.example.pokopop.pairing.v1";
    private static final String ACTIVE = "active", ENDPOINT = "last_peer";
    private final SharedPreferences prefs;

    SecurePairingStore(Context context) {
        prefs = context.getSharedPreferences("secure_pairing", Context.MODE_PRIVATE);
    }

    private SecretKey key(boolean create) throws GeneralSecurityException, IOException {
        KeyStore store = KeyStore.getInstance(PROVIDER);
        store.load(null);
        SecretKey existing = (SecretKey) store.getKey(ALIAS, null);
        if (existing != null) return requireHardwareBacked(existing);
        if (!create) throw new GeneralSecurityException();
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER);
        generator.init(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setKeySize(256).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setRandomizedEncryptionRequired(true).build());
        SecretKey generated = generator.generateKey();
        try {
            return requireHardwareBacked(generated);
        } catch (GeneralSecurityException error) {
            store.deleteEntry(ALIAS);
            throw error;
        }
    }

    private SecretKey requireHardwareBacked(SecretKey secret) throws GeneralSecurityException {
        KeyInfo info = KeyFactory.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER)
            .getKeySpec(secret, KeyInfo.class);
        boolean secure = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
            ? info.getSecurityLevel() == KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT ||
                info.getSecurityLevel() == KeyProperties.SECURITY_LEVEL_STRONGBOX
            : isInsideSecureHardware(info);
        if (!secure) throw new GeneralSecurityException("Secure hardware unavailable");
        return secret;
    }

    @SuppressWarnings("deprecation")
    private static boolean isInsideSecureHardware(KeyInfo info) {
        return info.isInsideSecureHardware();
    }

    private void write(String slot, JSONObject value) throws GeneralSecurityException, IOException {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key(true));
        cipher.updateAAD(slot.getBytes(StandardCharsets.UTF_8));
        byte[] iv = cipher.getIV();
        if (iv.length != 12) throw new GeneralSecurityException();
        byte[] plain = value.toString().getBytes(StandardCharsets.UTF_8);
        try {
            byte[] sealed = cipher.doFinal(plain);
            byte[] data = ByteBuffer.allocate(iv.length + sealed.length).put(iv).put(sealed).array();
            if (!prefs.edit().putString(slot, Base64.getEncoder().encodeToString(data)).commit()) throw new IOException();
        } finally {
            Arrays.fill(plain, (byte) 0);
        }
    }

    private JSONObject read(String slot) throws GeneralSecurityException, IOException, JSONException {
        String payload = prefs.getString(slot, null);
        if (payload == null) return null;
        byte[] bytes = Base64.getDecoder().decode(payload);
        if (bytes.length <= 28) throw new GeneralSecurityException();
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key(false), new GCMParameterSpec(128, bytes, 0, 12));
        cipher.updateAAD(slot.getBytes(StandardCharsets.UTF_8));
        byte[] plain = cipher.doFinal(bytes, 12, bytes.length - 12);
        try {
            return new JSONObject(new String(plain, StandardCharsets.UTF_8));
        } finally {
            Arrays.fill(plain, (byte) 0);
        }
    }

    void save(JSONObject pairing) throws GeneralSecurityException, IOException {
        write(ACTIVE, pairing);
    }

    JSONObject load() throws GeneralSecurityException, IOException, JSONException {
        return read(ACTIVE);
    }

    void remember(LanEndpoint peer) throws GeneralSecurityException, IOException, JSONException {
        write(ENDPOINT, new JSONObject().put("hostId", peer.hostId).put("ip", peer.ip.getHostAddress()).put("port", peer.port));
    }

    LanEndpoint lastPeer() throws GeneralSecurityException, IOException, JSONException {
        JSONObject obj = read(ENDPOINT);
        return obj == null ? null : LanEndpoint.parse(obj.getString("hostId"), obj.getString("ip"), obj.getInt("port"));
    }

    void clear() throws IOException, GeneralSecurityException {
        if (!prefs.edit().clear().commit()) throw new IOException();
        KeyStore store = KeyStore.getInstance(PROVIDER);
        store.load(null);
        store.deleteEntry(ALIAS);
    }
}
