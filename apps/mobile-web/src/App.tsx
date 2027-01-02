import { useEffect, useMemo, useRef, useState } from "react";
import {
  clearPairing,
  formatPairingUrl,
  getOrCreateDeviceId,
  loadPairing,
  parsePairingString,
  readPairingFromHash,
  savePairing,
  type Pairing,
} from "./protocol-client.js";
import {
  clearSecurePairing,
  extractPluginError,
  formatSasCode,
  getNativePairingPlugin,
  guessDeviceName,
  loadSecurePairing,
  normalizeLanPairing,
  parseLanDiscoveryUri,
  saveSecurePairing,
  triggerSuccessHaptic,
  type LanHost,
  type LanPairingTicket,
  type PluginListenerHandle,
} from "./native-pairing.js";
import { connect } from "./connection.js";
import { mountDeck } from "./deck.js";
import stage from "./stage.html?raw";

declare const __DECK_ART__: boolean;
declare const __OFFLINE_DEMO__: boolean;
const initialPairing = __OFFLINE_DEMO__ ? null : readPairingFromHash() ?? loadPairing();

async function writeClipboard(text: string) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {}
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.append(ta);
  let ok = false;
  try {
    ta.focus();
    ta.select();
    ok = document.execCommand("copy");
  } finally {
    ta.remove();
  }
  if (!ok) throw new Error("clipboard unavailable");
}

function QrIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16" />
      <rect x="7.5" y="7.5" width="3.5" height="3.5" rx=".7" />
      <rect x="13" y="7.5" width="3.5" height="3.5" rx=".7" />
      <rect x="7.5" y="13" width="3.5" height="3.5" rx=".7" />
      <path d="M13 13h1.5v1.5H13zm2.5 2h1v1.5h-3.5" />
    </svg>
  );
}

function MacIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <rect x="3.5" y="4.5" width="17" height="11.5" rx="2.2" />
      <path d="M9 19.5h6M12 16v3.5" />
    </svg>
  );
}

export default function App() {
  const nativePairing = useMemo(() => __OFFLINE_DEMO__ ? null : getNativePairingPlugin(), []);
  const [pairing, setPairing] = useState<Pairing | null>(() => (nativePairing ? null : initialPairing));
  const [hydrating, setHydrating] = useState<boolean>(() => Boolean(nativePairing?.loadSecurePairing));
  const [trial, setTrial] = useState(__OFFLINE_DEMO__);
  const [error, setError] = useState("");
  const [hosts, setHosts] = useState<LanHost[]>([]);
  const [discovering, setDiscovering] = useState(false);
  const [connectingHostId, setConnectingHostId] = useState<string | null>(null);
  const [lanSession, setLanSession] = useState<LanPairingTicket | null>(null);
  const [scanningQr, setScanningQr] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const pairActiveRef = useRef(false);
  const hostsRef = useRef<LanHost[]>([]);
  const lanSessionRef = useRef<LanPairingTicket | null>(null);

  useEffect(() => {
    if (!nativePairing?.loadSecurePairing) {
      if (nativePairing && initialPairing) setPairing(initialPairing);
      setHydrating(false);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const secure = await loadSecurePairing();
        if (cancelled) return;
        if (secure) {
          // Ensure no plaintext copy remains in WebView localStorage once Keychain holds the pairing.
          clearPairing();
          setPairing(secure);
          return;
        }
        if (initialPairing) {
          const migrated = await saveSecurePairing(initialPairing);
          if (migrated) {
            clearPairing();
          } else if (initialPairing.adminToken) {
            // A native admin credential must never fall back to WebView localStorage.
            // Keep it in this process only and require a fresh pairing after a reload.
            clearPairing();
            setError("钥匙串写入失败，本次仅在当前页面生效，下次打开前请重新配对");
          }
          if (!cancelled) setPairing(initialPairing);
        }
      } finally {
        if (!cancelled) setHydrating(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [nativePairing]);

  const showPairScreen = !hydrating && !pairing && !trial;
  pairActiveRef.current = showPairScreen;
  hostsRef.current = hosts;
  lanSessionRef.current = lanSession;

  useEffect(() => {
    if (!showPairScreen) return;
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", "#f4f3eb");
    const cap = (
      window as unknown as {
        Capacitor?: {
          isNativePlatform?: () => boolean;
          Plugins?: { StatusBar?: { setStyle?: (opts: { style: string }) => Promise<void> } };
        };
      }
    ).Capacitor;
    if (cap?.isNativePlatform?.()) void cap.Plugins?.StatusBar?.setStyle?.({ style: "LIGHT" }).catch(() => {});
  }, [showPairScreen]);

  useEffect(() => {
    if (!showPairScreen || !nativePairing) return;
    let cancelled = false;
    let handle: PluginListenerHandle | undefined;

    async function beginDiscovery() {
      try {
        setDiscovering(true);
        handle = await nativePairing!.addListener("hostsChanged", (data) => {
          if (cancelled) return;
          const list = Array.isArray(data?.hosts) ? data.hosts : [];
          setHosts(list);
        });
        if (cancelled) {
          void Promise.resolve(handle.remove()).catch(() => {});
          return;
        }
        await nativePairing!.startDiscovery();
      } catch {
        if (!cancelled) setDiscovering(false);
      }
    }

    function onVisibility() {
      if (!document.hidden && !cancelled && hostsRef.current.length === 0 && !lanSessionRef.current) {
        void nativePairing!.startDiscovery().catch(() => {});
      }
    }

    void beginDiscovery();
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibility);
      setDiscovering(false);
      setHosts([]);
      void Promise.resolve(handle?.remove?.()).catch(() => {});
      void nativePairing.stopDiscovery().catch(() => {});
    };
  }, [showPairScreen, nativePairing]);

  useEffect(() => {
    if (!showPairScreen || !nativePairing || !lanSession) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let consecutiveErrors = 0;
    let inFlight = false;
    const requestId = lanSession.requestId;

    const scheduleNext = () => {
      if (stopped) return;
      clearTimeout(timer);
      timer = setTimeout(() => void pollOnce(), 450);
    };

    const pollOnce = async () => {
      if (stopped || inFlight) return;
      inFlight = true;
      try {
        const result = await nativePairing.pollLanPairing({ requestId });
        if (stopped) return;
        consecutiveErrors = 0;
        if (result.status === "pending") {
          scheduleNext();
          return;
        }
        if (result.status === "approved") {
          const normalized = normalizeLanPairing(result.pairing);
          if (!normalized) {
            setLanSession(null);
            setError("收到的配对信息格式无效，请重试");
            return;
          }
          setLanSession(null);
          applyPairing(normalized);
          return;
        }
        setLanSession(null);
        setError(result.status === "rejected" ? "电脑端已拒绝这次配对" : "配对确认已超时，请重新点电脑连接");
      } catch (err) {
        if (stopped) return;
        consecutiveErrors += 1;
        if (consecutiveErrors < 3) {
          scheduleNext();
          return;
        }
        setLanSession(null);
        void nativePairing.cancelLanPairing({ requestId }).catch(() => {});
        setError(extractPluginError(err, "连接电脑中断，请检查同一 Wi-Fi 后重试"));
      } finally {
        inFlight = false;
      }
    };

    function onVisibility() {
      if (!document.hidden && !stopped) {
        clearTimeout(timer);
        void pollOnce();
      }
    }

    document.addEventListener("visibilitychange", onVisibility);
    scheduleNext();

    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [showPairScreen, nativePairing, lanSession]);

  useEffect(() => {
    if (hydrating || (!pairing && !trial)) return;
    if (!root.current) return;
    root.current.innerHTML = stage;
    const shareUrl = pairing ? formatPairingUrl(pairing, location.href) : "";
    // Start WebSocket handshake immediately in parallel with artwork decoding for instant live room load.
    const dispose = mountDeck(
      pairing ? (events: Parameters<typeof connect>[1]) => connect(pairing, events) : null,
      __DECK_ART__,
      __OFFLINE_DEMO__ ? null : () => {
        void (async () => {
          if (pairing) {
            await clearSecurePairing();
            clearPairing();
          }
          location.reload();
        })();
      },
      shareUrl
        ? async () => {
            await writeClipboard(shareUrl);
          }
        : null,
    );
    if (error) {
      const notice = document.getElementById("notice")!;
      notice.textContent = error;
      notice.hidden = false;
      setTimeout(() => (notice.hidden = true), 3200);
    }
    return () => {
      dispose?.();
    };
  }, [hydrating, pairing, trial]);

  useEffect(() => {
    if (!error || hydrating || (!pairing && !trial)) return;
    const notice = document.getElementById("notice");
    if (!notice) return;
    notice.textContent = error;
    notice.hidden = false;
    const timer = window.setTimeout(() => {
      notice.hidden = true;
    }, 3200);
    return () => window.clearTimeout(timer);
  }, [error, hydrating, pairing, trial]);

  function applyPairing(value: Pairing) {
    triggerSuccessHaptic();
    setError("");
    if (nativePairing?.saveSecurePairing) {
      void saveSecurePairing(value).then((stored) => {
        if (stored) {
          clearPairing();
        } else if (value.adminToken) {
          // Never persist a native admin token in ordinary localStorage when
          // Keychain storage is unavailable. The current React state remains
          // usable until this page is reloaded.
          clearPairing();
          setError("钥匙串写入失败，本次仅在当前页面生效，下次打开前请重新配对");
        } else if (!savePairing(value)) {
          setError("钥匙串与本地存储均不可用，本次仅在当前页面生效");
        }
      });
    } else if (!savePairing(value)) {
      setError("浏览器禁止本地存储，本次仅在当前页面生效");
    }
    setPairing(value);
  }

  function submitLink(raw: string, invalidMessage = "配对链接格式不正确") {
    const value = parsePairingString(raw.trim());
    if (!value) {
      setError(invalidMessage);
      return false;
    }
    applyPairing(value);
    return true;
  }

  async function handleConnectHost(host: LanHost) {
    if (!nativePairing || connectingHostId || lanSession || scanningQr) return;
    setError("");
    setConnectingHostId(host.id);
    try {
      const ticket = await nativePairing.startLanPairing({
        id: host.id,
        deviceId: getOrCreateDeviceId(),
        deviceName: guessDeviceName(),
      });
      if (!pairActiveRef.current) {
        void nativePairing.cancelLanPairing({ requestId: ticket.requestId }).catch(() => {});
        return;
      }
      setLanSession(ticket);
    } catch (err) {
      setError(extractPluginError(err, "无法连接这台电脑，请检查同一 Wi-Fi 后重试"));
    } finally {
      setConnectingHostId(null);
    }
  }

  async function handleCancelLan() {
    const active = lanSession;
    setLanSession(null);
    setError("");
    if (active && nativePairing) {
      await nativePairing.cancelLanPairing({ requestId: active.requestId }).catch(() => {});
    }
  }

  async function handleScanQr() {
    if (!nativePairing || scanningQr || connectingHostId || lanSession) return;
    setError("");
    setScanningQr(true);
    try {
      const result = await nativePairing.scanQr();
      if (result.cancelled) return;
      if (result.denied) {
        setError("未开启相机权限，请前往系统「设置 → PokoPop」打开相机");
        return;
      }
      if (result.value) {
        const direct = parseLanDiscoveryUri(result.value);
        if (direct) {
          if (!nativePairing.startLanPairingDirect) {
            setError("当前版本不支持局域网直连，请粘贴电脑端配对链接");
            return;
          }
          setConnectingHostId("direct:" + direct.hostId);
          try {
            const ticket = await nativePairing.startLanPairingDirect({
              ...direct,
              deviceId: getOrCreateDeviceId(),
              deviceName: guessDeviceName(),
            });
            if (pairActiveRef.current) setLanSession(ticket);
            else void nativePairing.cancelLanPairing({ requestId: ticket.requestId }).catch(() => {});
          } catch (err) {
            setError(extractPluginError(err, "无法连接这台电脑，请检查同一 Wi-Fi 后重试"));
          } finally {
            setConnectingHostId(null);
          }
        } else {
          submitLink(result.value, "这不是有效的 PokoPop 配对二维码");
        }
      }
    } catch (err) {
      setError(extractPluginError(err, "暂时无法打开相机，请稍后再试"));
    } finally {
      setScanningQr(false);
    }
  }

  async function handleRefreshDiscovery() {
    if (!nativePairing || connectingHostId || lanSession) return;
    setError("");
    setDiscovering(true);
    await nativePairing.startDiscovery().catch(() => setDiscovering(false));
  }

  if (hydrating) return <main id="pair" aria-busy="true" />;
  if (pairing || trial) return <div ref={root} />;

  if (nativePairing && lanSession) {
    return (
      <main id="pair">
        <div className="pair-card pair-sas">
          <h1>
            <img src="./apple-touch-icon.png" alt="" width="64" height="64" />
            PokoPop
          </h1>
          <p className="pair-sas-host">正在连接 {lanSession.hostName}</p>
          <div className="pair-code" aria-label="6 位核对码">
            {formatSasCode(lanSession.code)}
          </div>
          <p className="pair-sas-tip">请在电脑弹窗核对这 6 位数字，确认一致后点「允许」</p>
          <p className="pair-waiting">
            <span className="pair-dot" aria-hidden="true" />
            等待电脑确认…
          </p>
          <button type="button" className="pair-cancel" onClick={() => void handleCancelLan()}>
            取消配对
          </button>
        </div>
      </main>
    );
  }

  return (
    <main id="pair">
      <div className="pair-card">
        <h1>
          <img src="./apple-touch-icon.png" alt="" width={nativePairing ? 64 : 80} height={nativePairing ? 64 : 80} />
          PokoPop
        </h1>

        {nativePairing && (
          <>
            <section className="pair-nearby" aria-label="附近电脑">
              <div className="pair-nearby-head">
                <span>附近电脑</span>
                <button
                  type="button"
                  className="pair-refresh"
                  disabled={Boolean(connectingHostId)}
                  onClick={() => void handleRefreshDiscovery()}
                >
                  {hosts.length > 0 ? `${hosts.length} 台在线 · 刷新` : "刷新"}
                </button>
              </div>
              {hosts.length > 0 ? (
                <div className="pair-hosts">
                  {hosts.map((host) => {
                    const busy = connectingHostId === host.id;
                    return (
                      <button
                        key={host.id}
                        type="button"
                        className="pair-host"
                        disabled={Boolean(connectingHostId) || scanningQr}
                        onClick={() => void handleConnectHost(host)}
                      >
                        <MacIcon />
                        <span className="pair-host-name">{host.name}</span>
                        <span className="pair-host-cta">{busy ? "连接中…" : "连接"}</span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="pair-searching">
                  <span className="pair-dot" aria-hidden="true" />
                  <span>{discovering ? "正在搜寻同一 Wi-Fi 下的电脑…" : "暂未发现附近电脑"}</span>
                </div>
              )}
            </section>

            <button
              type="button"
              className="pair-primary pair-scan"
              disabled={Boolean(connectingHostId) || scanningQr}
              onClick={() => void handleScanQr()}
            >
              <QrIcon />
              <span>{scanningQr ? "正在打开相机…" : "扫一扫连接电脑"}</span>
            </button>

            <div className="pair-divider">
              <span>或粘贴配对链接</span>
            </div>
          </>
        )}

        <form
          className={nativePairing ? "pair-inline" : "pair-web-form"}
          onSubmit={(event) => {
            event.preventDefault();
            submitLink(String(new FormData(event.currentTarget).get("link")));
          }}
        >
          <input
            name="link"
            type="text"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            aria-label="粘贴配对链接"
            autoComplete="off"
            placeholder="粘贴电脑端配对链接"
            required
            onChange={(event) => {
              if (parsePairingString(event.currentTarget.value.trim())) {
                submitLink(event.currentTarget.value);
              }
            }}
          />
          <button type="submit" className={nativePairing ? "pair-inline-submit" : "pair-primary"}>
            {nativePairing ? "连接" : "配对连接"}
          </button>
        </form>

        {error && (
          <p className="pair-error" role="alert">
            {error}
          </p>
        )}

        <button
          type="button"
          className="pair-ghost"
          onClick={() => {
            setError("");
            setTrial(true);
          }}
        >
          先离线试用
        </button>
      </div>
    </main>
  );
}
