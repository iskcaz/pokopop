package com.example.pokopop;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.nsd.DiscoveryRequest;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import androidx.annotation.NonNull;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.net.InetAddress;
import java.security.KeyPair;
import java.util.ArrayDeque;
import java.util.HashSet;
import java.util.Locale;
import java.util.Map;
import java.util.Arrays;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONException;
import org.json.JSONObject;

@CapacitorPlugin(
    name = "PokeDeckPairing",
    permissions = {
        @Permission(alias = "camera", strings = Manifest.permission.CAMERA),
        @Permission(alias = "localNetwork", strings = Manifest.permission.ACCESS_LOCAL_NETWORK)
    }
)
public final class PokeDeckPairingPlugin extends Plugin {
    private static final String SERVICE = "_pokedeck._tcp";
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Executor mainExecutor = runnable -> main.post(runnable);
    private final ExecutorService io = Executors.newCachedThreadPool();
    private final Map<String, LanEndpoint> hosts = new ConcurrentHashMap<>();
    private final Map<String, LanEndpoint> cache = new ConcurrentHashMap<>();
    private volatile NsdManager nsd;
    private volatile NsdManager.DiscoveryListener discovery;
    private volatile WifiManager.MulticastLock multicast;
    private volatile Session session;
    private volatile boolean scanning;
    private volatile String polling;
    private volatile boolean starting;
    private volatile int browseGeneration;
    private final ArrayDeque<NsdServiceInfo> legacyQueue = new ArrayDeque<>();
    private final Set<String> legacyQueuedNames = new HashSet<>();
    private boolean legacyResolving;
    private PluginCall pendingLocalCall;
    private Runnable pendingLocalAction;
    private final Map<NsdManager.ServiceInfoCallback, String> serviceCallbacks = new ConcurrentHashMap<>();

    private static final class Session {
        final String requestId, pollToken, hostName, hostId;
        final LanEndpoint endpoint;
        final LanPairingCrypto crypto;
        Session(String id, String token, String name, String host, LanEndpoint ep, LanPairingCrypto c) {
            requestId=id;pollToken=token;hostName=name;hostId=host;endpoint=ep;crypto=c;
        }
    }

    @PluginMethod
    public void startDiscovery(PluginCall call) {
        if (!withLocalNetwork(call, this::discover)) return;
        discover();
        call.resolve();
    }

    private void discover() {
        stopDiscoveryInternal();
        final int generation = browseGeneration;
        WifiManager wifi = (WifiManager) getContext().getApplicationContext().getSystemService(WifiManager.class);
        if (wifi != null) {
            multicast = wifi.createMulticastLock("PokoPop.discovery");
            multicast.setReferenceCounted(false);
            try { multicast.acquire(); } catch (RuntimeException error) { multicast = null; }
        }
        nsd = (NsdManager) getContext().getApplicationContext().getSystemService(NsdManager.class);
        if (nsd == null) { stopDiscoveryInternal(); return; }
        hosts.clear();
        discovery = new NsdManager.DiscoveryListener() {
            @Override public void onDiscoveryStarted(String serviceType) {}
            @Override public void onDiscoveryStopped(String serviceType) {}
            @Override public void onStartDiscoveryFailed(String serviceType, int errorCode) { if(generation==browseGeneration)stopDiscoveryInternal(); }
            @Override public void onStopDiscoveryFailed(String serviceType, int errorCode) {}
            @Override public void onServiceFound(NsdServiceInfo info) {
                if (!isServiceType(info.getServiceType())) return;
                resolve(info, generation);
            }
            @Override public void onServiceLost(NsdServiceInfo info) { if(generation==browseGeneration)removeService(info); }
        };
        try { nsd.discoverServices(SERVICE, NsdManager.PROTOCOL_DNS_SD, discovery); }
        catch (RuntimeException ignored) { stopDiscoveryInternal(); return; }
        emitHosts();
    }

    private void resolve(NsdServiceInfo info, int generation) {
        NsdManager manager = nsd;
        if (manager == null || generation != browseGeneration) return;
        if (!isServiceType(info.getServiceType())) return;
        if (Build.VERSION.SDK_INT < 34) {
            synchronized (this) {
                if (generation != browseGeneration || !legacyQueuedNames.add(info.getServiceName())) return;
                legacyQueue.addLast(info);
                if (legacyResolving) return;
                legacyResolving = true;
            }
            resolveLegacyNext(generation);
            return;
        }
        if (Build.VERSION.SDK_INT >= 34) {
            NsdManager.ServiceInfoCallback callback = new NsdManager.ServiceInfoCallback() {
                @Override public void onServiceInfoCallbackRegistered() {}
                @Override public void onServiceInfoCallbackRegistrationFailed(int errorCode) { serviceCallbacks.remove(this); }
                @Override public void onServiceInfoCallbackUnregistered() { serviceCallbacks.remove(this); }
                @Override public void onServiceLost() { serviceCallbacks.remove(this); if(generation==browseGeneration)removeService(info); }
                @Override public void onServiceUpdated(@NonNull NsdServiceInfo found) {
                    if (generation == browseGeneration) inspect(found, true);
                }
            };
            serviceCallbacks.put(callback, info.getServiceName());
            try { manager.registerServiceInfoCallback(info, mainExecutor, callback); } catch (RuntimeException error) {
                serviceCallbacks.remove(callback);
            }
            return;
        }
    }

    private void resolveLegacyNext(int generation) {
        final NsdManager manager = nsd;
        final NsdServiceInfo info;
        synchronized (this) {
            if (generation != browseGeneration || manager == null) return;
            info = legacyQueue.pollFirst();
            if (info == null) { legacyResolving = false; return; }
        }
        try {
            manager.resolveService(info, new NsdManager.ResolveListener() {
                private void advance() {
                    synchronized (PokeDeckPairingPlugin.this) {
                        if (generation != browseGeneration) return;
                        legacyQueuedNames.remove(info.getServiceName());
                        legacyResolving = false;
                    }
                    resolveLegacyNext(generation);
                }
                @Override public void onResolveFailed(NsdServiceInfo serviceInfo, int errorCode) { advance(); }
                @Override public void onServiceResolved(NsdServiceInfo found) {
                    if (generation == browseGeneration) inspect(found, false);
                    advance();
                }
            });
        } catch (RuntimeException ignored) {
            synchronized (this) {
                if (generation != browseGeneration) return;
                legacyQueuedNames.remove(info.getServiceName());
                legacyResolving = false;
            }
            resolveLegacyNext(generation);
        }
    }

    private void inspect(NsdServiceInfo info, boolean hasAddresses) {
        Map<String, byte[]> attrs = info.getAttributes();
        String ver = text(attrs.get("ver")), id = text(attrs.get("hostId"));
        if (id == null) id = text(attrs.get("hostid"));
        if (!"1".equals(ver) || !"1".equals(text(attrs.get("direct"))) || id == null || !LanNetworkValidator.validHostId(id)) return;
        java.util.List<InetAddress> addresses = hasAddresses ? info.getHostAddresses()
            : info.getHost() == null ? java.util.Collections.emptyList() : java.util.Collections.singletonList(info.getHost());
        for (InetAddress address : addresses) {
            LanEndpoint endpoint = LanEndpoint.parse(id, address.getHostAddress(), info.getPort());
            if (endpoint != null) {
                hosts.put(id + "@" + info.getServiceName(), endpoint);
                cache.put(id, endpoint);
                emitHosts();
                return;
            }
        }
    }

    private static String text(byte[] value) {
        return value == null ? null : new String(value, java.nio.charset.StandardCharsets.UTF_8).trim();
    }
    private static boolean isServiceType(String value) {
        return value != null && SERVICE.equalsIgnoreCase(value.replaceAll("\\.$", ""));
    }
    private void removeService(NsdServiceInfo info) {
        String suffix = "@" + info.getServiceName();
        hosts.keySet().removeIf(key -> key.endsWith(suffix));
        emitHosts();
    }
    private void emitHosts() {
        JSArray array = new JSArray();
        hosts.entrySet().stream().sorted(Map.Entry.comparingByKey()).forEach(entry -> {
            String[] key = entry.getKey().split("@", 2);
            array.put(new JSObject().put("id", entry.getKey()).put("name", key.length > 1 ? key[1] : key[0])
                .put("hostId", entry.getValue().hostId));
        });
        notifyListeners("hostsChanged", new JSObject().put("hosts", array));
    }

    @PluginMethod
    public void stopDiscovery(PluginCall call) { stopDiscoveryInternal(); call.resolve(); }
    private void stopDiscoveryInternal() {
        browseGeneration++;
        synchronized (this) { legacyQueue.clear(); legacyQueuedNames.clear(); legacyResolving = false; }
        NsdManager manager = nsd; NsdManager.DiscoveryListener listener = discovery;
        nsd = null; discovery = null; hosts.clear(); emitHosts();
        if (manager != null && Build.VERSION.SDK_INT >= 34) {
            for (NsdManager.ServiceInfoCallback callback : serviceCallbacks.keySet()) {
                try { manager.unregisterServiceInfoCallback(callback); } catch (RuntimeException ignored) {}
            }
        }
        serviceCallbacks.clear();
        if (manager != null && listener != null) try { manager.stopServiceDiscovery(listener); } catch (RuntimeException ignored) {}
        WifiManager.MulticastLock lock = multicast; multicast = null;
        if (lock != null && lock.isHeld()) lock.release();
    }

    @PluginMethod
    public void startLanPairing(PluginCall call) {
        String id = call.getString("id"), deviceId = call.getString("deviceId"), name = call.getString("deviceName");
        LanEndpoint endpoint = id == null ? null : hosts.get(id);
        LanEndpoint selected = endpoint;
        if (!withLocalNetwork(call, () -> startPairing(call, selected, deviceId, name, selected == null ? null : selected.hostId))) return;
        startPairing(call, endpoint, deviceId, name, endpoint == null ? null : endpoint.hostId);
    }

    @PluginMethod
    public void startLanPairingDirect(PluginCall call) {
        String host = call.getString("host"), id = call.getString("hostId"), deviceId = call.getString("deviceId"), name = call.getString("deviceName");
        Integer port = call.getInt("port");
        LanEndpoint endpoint = port == null ? null : LanEndpoint.parse(id, host, port);
        if (!withLocalNetwork(call, () -> startPairing(call, endpoint, deviceId, name, id))) return;
        startPairing(call, endpoint, deviceId, name, id);
    }

    private void startPairing(PluginCall call, LanEndpoint endpoint, String deviceId, String deviceName, String hostId) {
        if (endpoint == null) { call.reject("电脑已离线，请重新搜索。", "HOST_NOT_FOUND"); return; }
        if (deviceId == null || !deviceId.matches("[A-Za-z0-9._:-]{1,128}") || deviceName == null) {
            call.reject("缺少设备信息。", "INVALID_DEVICE"); return;
        }
        synchronized (this) {
            if (session != null || starting) { call.reject("正在配对中。", "BUSY"); return; }
            starting = true;
        }
        io.execute(() -> {
            try {
                KeyPair keys = LanPairingCrypto.generate();
                JSONObject body = new JSONObject().put("deviceId", deviceId).put("deviceName", deviceName)
                    .put("clientType", "android_app").put("clientPublicKey", Base64.encodeToString(LanPairingCrypto.encode(keys), Base64.NO_WRAP));
                JSONObject reply = endpoint.send("/pair/request", body);
                String requestId = reply.getString("requestId"), token = reply.getString("pollToken");
                String serverKey = reply.getString("serverPublicKey");
                try { if (!java.util.UUID.fromString(requestId).toString().equalsIgnoreCase(requestId)) throw new Exception(); }
                catch (IllegalArgumentException error) { throw new Exception(); }
                if (!token.matches("[0-9a-fA-F]{64}")) throw new Exception();
                LanPairingCrypto crypto = new LanPairingCrypto(keys, Base64.decode(serverKey, Base64.DEFAULT));
                session = new Session(requestId, token, reply.optString("hostName", ""), hostId, endpoint, crypto);
                Session created = session;
                main.post(() -> call.resolve(new JSObject().put("requestId", requestId).put("hostName", created.hostName).put("code", crypto.code)));
                main.postDelayed(() -> { if(session == created) session = null; }, 60_000);
            } catch (LanEndpoint.InvalidReply e) {
                String code = e.status == 409 ? "BUSY" : e.status == 429 ? "RATE_LIMITED" : "INVALID_RESPONSE";
                String message = e.status == 409 ? "电脑正在处理其他配对请求。"
                    : e.status == 429 ? "配对请求过于频繁，请稍后重试。" : "无法验证电脑的配对信息。";
                main.post(() -> call.reject(message, code));
            } catch (Exception e) {
                main.post(() -> call.reject("无法连接电脑，请检查同一 Wi-Fi 和本地网络权限。", "UNREACHABLE"));
            } finally {
                synchronized (this) { starting = false; }
            }
        });
    }

    @PluginMethod
    public void pollLanPairing(PluginCall call) {
        String requestId = call.getString("requestId"); Session current = session;
        if (current == null || requestId == null || !requestId.equals(current.requestId)) { call.resolve(new JSObject().put("status", "expired")); return; }
        synchronized (this) {
            if (requestId.equals(polling)) { call.resolve(new JSObject().put("status", "pending")); return; }
            polling = requestId;
        }
        io.execute(() -> {
            try {
                JSONObject result = current.endpoint.send("/pair/status?id=" + current.requestId + "&token=" + current.pollToken, null);
                if (session != current) { main.post(() -> call.resolve(new JSObject().put("status", "expired"))); return; }
                String status = result.optString("status", "expired");
                if ("pending".equals(status)) { main.post(() -> { if(requestId.equals(polling)) polling=null; call.resolve(new JSObject().put("status", "pending")); }); return; }
                if (!"approved".equals(status)) {
                    synchronized(this){if(session!=current){main.post(()->call.resolve(new JSObject().put("status","expired")));return;}session=null;}
                    main.post(() -> call.resolve(new JSObject().put("status", status))); return;
                }
                byte[] plain = current.crypto.open(current.requestId, Base64.decode(result.getString("iv"), Base64.DEFAULT),
                    Base64.decode(result.getString("ciphertext"), Base64.DEFAULT), Base64.decode(result.getString("tag"), Base64.DEFAULT));
                JSONObject pairing;
                try { pairing = new JSONObject(new String(plain, java.nio.charset.StandardCharsets.UTF_8)); }
                finally { Arrays.fill(plain,(byte)0); }
                if (pairing.optString("roomId").isEmpty() || pairing.optString("secretKey").isEmpty()) throw new Exception();
                synchronized(this){if(session!=current){main.post(()->call.resolve(new JSObject().put("status","expired")));return;}session=null;}
                cache.put(current.hostId, current.endpoint);
                try { new SecurePairingStore(getContext()).remember(current.endpoint); } catch (Exception ignored) {}
                main.post(() -> call.resolve(new JSObject().put("status", "approved").put("pairing", pairing)));
            } catch (LanEndpoint.InvalidReply e) {
                synchronized(this){if(session==current)session=null;}
                main.post(() -> call.reject("无法验证电脑的配对信息。", "INVALID_RESPONSE"));
            } catch (java.io.IOException e) {
                // A transient socket timeout is retryable until the 60-second ticket expires.
                main.post(() -> call.reject("连接电脑中断，请检查同一 Wi-Fi 后重试。", "UNREACHABLE"));
            } catch (Exception e) {
                synchronized(this){if(session==current)session=null;}
                main.post(() -> call.reject("无法验证电脑的配对信息。", "INVALID_RESPONSE"));
            } finally {
                if (requestId.equals(polling)) polling = null;
            }
        });
    }

    @PluginMethod
    public void cancelLanPairing(PluginCall call) {
        Session current;
        synchronized(this){current=session;session=null;}
        if (current == null) { call.resolve(); return; }
        io.execute(() -> { try {
            current.endpoint.send("/pair/cancel", new JSONObject().put("id", current.requestId).put("pollToken", current.pollToken));
        } catch (Exception ignored) {}
        main.post(call::resolve);
        });
    }

    @PluginMethod
    public void scanQr(PluginCall call) {
        if (scanning) { call.reject("扫码已打开。", "BUSY"); return; }
        scanning = true;
        if (getPermissionState("camera") != com.getcapacitor.PermissionState.GRANTED) {
            try { requestPermissionForAlias("camera", call, "cameraResult"); }
            catch (RuntimeException error) { scanning=false;call.reject("无法申请相机权限。","CAMERA_UNAVAILABLE"); }
            return;
        }
        launchScanner(call);
    }
    @PermissionCallback
    private void cameraResult(PluginCall call) {
        if (call == null) return;
        if (getPermissionState("camera") != com.getcapacitor.PermissionState.GRANTED) {
            scanning = false; call.resolve(new JSObject().put("cancelled", false).put("denied", true)); return;
        }
        launchScanner(call);
    }
    private void launchScanner(PluginCall call) {
        try {
            Intent intent = new Intent(getContext(), QrScannerActivity.class);
            startActivityForResult(call, intent, "scannerResult");
        } catch (RuntimeException error) {
            scanning=false;call.reject("暂时无法打开扫码页面。","CAMERA_UNAVAILABLE");
        }
    }
    @ActivityCallback
    private void scannerResult(PluginCall call, androidx.activity.result.ActivityResult result) {
        scanning = false;
        if (call == null) return;
        if (result.getResultCode() == Activity.RESULT_OK && result.getData() != null) {
            call.resolve(new JSObject().put("value", result.getData().getStringExtra(QrScannerActivity.EXTRA_VALUE)).put("cancelled", false));
        } else if (result.getResultCode() == QrScannerActivity.RESULT_UNAVAILABLE) call.reject("无法使用相机，请稍后重试。", "CAMERA_UNAVAILABLE");
        else call.resolve(new JSObject().put("cancelled", true));
    }

    @PluginMethod
    public void saveSecurePairing(PluginCall call) {
        try { new SecurePairingStore(getContext()).save(new JSONObject(call.getData().getJSONObject("pairing").toString())); call.resolve(new JSObject().put("ok", true)); }
        catch (Exception e) { call.reject("无法写入安全存储。", "KEYSTORE_ERROR"); }
    }
    @PluginMethod
    public void loadSecurePairing(PluginCall call) {
        try { JSONObject value = new SecurePairingStore(getContext()).load(); call.resolve(value == null ? new JSObject() : new JSObject().put("pairing", value)); }
        catch (Exception e) { call.resolve(new JSObject()); }
    }
    @PluginMethod
    public void clearSecurePairing(PluginCall call) {
        try { new SecurePairingStore(getContext()).clear(); call.resolve(new JSObject().put("ok", true)); }
        catch (Exception e) { call.reject("无法清除安全存储。", "KEYSTORE_ERROR"); }
    }
    @PluginMethod
    public void resolveLanHost(PluginCall call) {
        String id = call.getString("hostId");
        if (!LanNetworkValidator.validHostId(id)) { call.resolve(new JSObject()); return; }
        String hostId = id.toLowerCase(Locale.ROOT);
        if (!withLocalNetwork(call, () -> resolveHost(call, hostId))) return;
        resolveHost(call, hostId);
    }

    private void resolveHost(PluginCall call, String hostId) {
        long deadline = System.nanoTime() + java.util.concurrent.TimeUnit.MILLISECONDS.toNanos(1800);
        NsdManager manager = (NsdManager) getContext().getApplicationContext().getSystemService(NsdManager.class);
        if (manager == null) { probeCache(call, hostId, deadline); return; }
        WifiManager wifi = (WifiManager) getContext().getApplicationContext().getSystemService(WifiManager.class);
        WifiManager.MulticastLock browseLock = wifi == null ? null : wifi.createMulticastLock("PokoPop.resolve");
        if (browseLock != null) try { browseLock.setReferenceCounted(false); browseLock.acquire(); } catch (RuntimeException error) { browseLock = null; }
        final WifiManager.MulticastLock heldLock = browseLock;
        java.util.concurrent.atomic.AtomicBoolean done = new java.util.concurrent.atomic.AtomicBoolean(false);
        final NsdManager.DiscoveryListener[] holder = new NsdManager.DiscoveryListener[1];
        final java.util.Set<NsdManager.ServiceInfoCallback> callbacks = ConcurrentHashMap.newKeySet();
        final java.util.concurrent.ConcurrentLinkedQueue<NsdServiceInfo> legacyQueue = new java.util.concurrent.ConcurrentLinkedQueue<>();
        final java.util.concurrent.atomic.AtomicBoolean legacyBusy = new java.util.concurrent.atomic.AtomicBoolean(false);
        final Runnable[] nextLegacy = new Runnable[1];
        nextLegacy[0] = () -> {
            if (done.get() || legacyBusy.get()) return;
            NsdServiceInfo candidate = legacyQueue.poll();
            if (candidate == null || !legacyBusy.compareAndSet(false,true)) return;
            try {
                manager.resolveService(candidate,new NsdManager.ResolveListener(){
                    private void next(){legacyBusy.set(false);main.post(nextLegacy[0]);}
                    @Override public void onResolveFailed(NsdServiceInfo service,int error){next();}
                    @Override public void onServiceResolved(NsdServiceInfo found){
                        String foundId=text(found.getAttributes().get("hostId"));if(foundId==null)foundId=text(found.getAttributes().get("hostid"));
                        if("1".equals(text(found.getAttributes().get("ver")))&&"1".equals(text(found.getAttributes().get("direct")))&&hostId.equalsIgnoreCase(foundId)){
                            InetAddress address=found.getHost();LanEndpoint endpoint=address==null?null:LanEndpoint.parse(hostId,address.getHostAddress(),found.getPort());
                            if(endpoint!=null&&done.compareAndSet(false,true)){try{manager.stopServiceDiscovery(holder[0]);}catch(RuntimeException ignored){};if(heldLock!=null&&heldLock.isHeld())heldLock.release();probeEndpoint(call,endpoint,deadline);legacyBusy.set(false);return;}
                        }
                        next();
                    }
                });
            } catch(RuntimeException error) { legacyBusy.set(false);main.post(nextLegacy[0]); }
        };
        final Runnable timeout = () -> {
            if(!done.compareAndSet(false,true))return;
            for(NsdManager.ServiceInfoCallback callback:callbacks)try{manager.unregisterServiceInfoCallback(callback);}catch(RuntimeException ignored){}
            callbacks.clear();
            try{manager.stopServiceDiscovery(holder[0]);}catch(RuntimeException ignored){}
            if(heldLock!=null&&heldLock.isHeld())heldLock.release();
            probeCache(call,hostId,deadline);
        };
        NsdManager.DiscoveryListener listener = new NsdManager.DiscoveryListener() {
            @Override public void onDiscoveryStarted(String type) {}
            @Override public void onDiscoveryStopped(String type) {}
            @Override public void onStartDiscoveryFailed(String type,int error){main.post(timeout);}
            @Override public void onStopDiscoveryFailed(String type,int error){}
            @Override public void onServiceLost(NsdServiceInfo info){}
            @Override public void onServiceFound(NsdServiceInfo info) {
                if (!isServiceType(info.getServiceType())) return;
                if (Build.VERSION.SDK_INT >= 34) {
                    NsdManager.ServiceInfoCallback cb = new NsdManager.ServiceInfoCallback() {
                        @Override public void onServiceInfoCallbackRegistered() {}
                        @Override public void onServiceInfoCallbackRegistrationFailed(int error) { callbacks.remove(this); }
                        @Override public void onServiceInfoCallbackUnregistered() {}
                        @Override public void onServiceLost() {}
                        @Override public void onServiceUpdated(@NonNull NsdServiceInfo found) {
                            String foundId=text(found.getAttributes().get("hostId"));
                            if(foundId==null)foundId=text(found.getAttributes().get("hostid"));
                            if (!"1".equals(text(found.getAttributes().get("ver"))) || !"1".equals(text(found.getAttributes().get("direct"))) || !hostId.equalsIgnoreCase(foundId)) return;
                            for (InetAddress address : found.getHostAddresses()) {
                                LanEndpoint endpoint = LanEndpoint.parse(hostId,address.getHostAddress(),found.getPort());
                            if(endpoint!=null && done.compareAndSet(false,true)) { for(NsdManager.ServiceInfoCallback callback:callbacks)try{manager.unregisterServiceInfoCallback(callback);}catch(RuntimeException ignored){};callbacks.clear();try{manager.stopServiceDiscovery(holder[0]);}catch(RuntimeException ignored){};if(heldLock!=null&&heldLock.isHeld())heldLock.release();probeEndpoint(call,endpoint,deadline);return; }
                            }
                        }
                    };
                    callbacks.add(cb);
                    try{manager.registerServiceInfoCallback(info,io,cb);}catch(RuntimeException ignored){callbacks.remove(cb);}
                } else {
                    legacyQueue.offer(info);
                    main.post(nextLegacy[0]);
                }
            }
        };
        holder[0]=listener;
        try { manager.discoverServices(SERVICE,NsdManager.PROTOCOL_DNS_SD,listener); main.postDelayed(timeout,1000); }
        catch(RuntimeException error) { timeout.run(); }
    }

    private void probeCache(PluginCall call,String hostId,long deadline){
        LanEndpoint known=cache.get(hostId);
        if(known==null)try{LanEndpoint saved=new SecurePairingStore(getContext()).lastPeer();if(saved!=null&&hostId.equals(saved.hostId))known=saved;}catch(Exception ignored){}
        if(known==null){call.resolve(new JSObject());return;}
        probeEndpoint(call,known,deadline);
    }
    private void probeEndpoint(PluginCall call,LanEndpoint endpoint,long deadline){
        long remaining=java.util.concurrent.TimeUnit.NANOSECONDS.toMillis(deadline-System.nanoTime());
        int budget=(int)Math.max(1,Math.min(800,remaining));
        io.execute(()->{boolean ready=endpoint.reachable(budget);main.post(()->call.resolve(ready?new JSObject().put("url",endpoint.webSocketUrl()):new JSObject()));});
    }

    private boolean withLocalNetwork(PluginCall call,Runnable action){
        if(Build.VERSION.SDK_INT<37 || getPermissionState("localNetwork")==com.getcapacitor.PermissionState.GRANTED) return true;
        if(pendingLocalCall!=null){call.reject("正在请求局域网访问权限。","BUSY");return false;}
        pendingLocalCall=call;pendingLocalAction=action;
        try{requestPermissionForAlias("localNetwork",call,"localNetworkResult");}catch(RuntimeException error){pendingLocalCall=null;pendingLocalAction=null;if("resolveLanHost".equals(call.getMethodName()))call.resolve(new JSObject());else call.reject("未授予局域网访问权限。","LOCAL_NETWORK_DENIED");}
        return false;
    }
    @PermissionCallback private void localNetworkResult(PluginCall call){
        Runnable action=pendingLocalAction;pendingLocalAction=null;pendingLocalCall=null;
        if(call==null)return;
        if(getPermissionState("localNetwork")!=com.getcapacitor.PermissionState.GRANTED){
            if("startDiscovery".equals(call.getMethodName()))call.reject("未授予局域网访问权限。","LOCAL_NETWORK_DENIED");
            else if("resolveLanHost".equals(call.getMethodName()))call.resolve(new JSObject());
            else call.reject("未授予局域网访问权限。","LOCAL_NETWORK_DENIED");
            return;
        }
        if(action!=null)action.run();
        if("startDiscovery".equals(call.getMethodName()))call.resolve();
    }

    @Override protected void handleOnDestroy() { stopDiscoveryInternal(); session = null; io.shutdownNow(); }
}
