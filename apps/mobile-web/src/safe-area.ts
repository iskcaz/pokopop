type NativeInsets = { top: number; bottom: number };
type Platform = { getPlatform?: () => string; isNativePlatform?: () => boolean };

function positive(value: number | undefined) {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : 0;
}

// The native bridge and CSS environment can recover on different frames.
// Remember unscaled pixels per edge and per deck, before the stage transform.
export function createSafeAreaReader() {
  let knownSafeTop = 0;
  let knownSafeBottom = 0;
  return (
    paddingTop: string,
    paddingBottom: string,
    native: NativeInsets | undefined,
    capacitor: Platform | undefined,
    portrait: boolean,
  ) => {
    const platform = capacitor?.getPlatform?.();
    const ios = platform === 'ios' ||
      (platform === undefined && (capacitor?.isNativePlatform?.() ?? native !== undefined));
    const useInsets = ios || platform === 'android';
    const top = Math.max(positive(parseFloat(paddingTop)), useInsets ? positive(native?.top) : 0);
    const bottom = Math.max(positive(parseFloat(paddingBottom)), useInsets ? positive(native?.bottom) : 0);

    // Only WKWebView needs a sticky portrait fallback. Android bars may actually disappear.
    if (!ios || !portrait) return { top, bottom };
    if (top) knownSafeTop = top;
    if (bottom) knownSafeBottom = bottom;
    return { top: knownSafeTop, bottom: knownSafeBottom };
  };
}

// WKWebView can restore env() after the last viewport resize. Observe a probe
// whose width and height depend only on the raw top and bottom insets.
export function watchSafeArea(probe: Element, resize: () => void, signal: AbortSignal) {
  if (signal.aborted) return;
  let frame: number | undefined;
  let timers: ReturnType<typeof setTimeout>[] = [];
  function cancel() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    timers.forEach(clearTimeout);
    timers = [];
  }
  function refresh() {
    if (!document.hidden && !signal.aborted) resize();
  }
  function restore() {
    // A single resume may fire visibilitychange, pageshow and focus together.
    cancel();
    if (document.hidden || signal.aborted) return;
    resize();
    frame = requestAnimationFrame(refresh);
    timers = [120, 400].map(delay => setTimeout(refresh, delay));
  }
  document.addEventListener('visibilitychange', restore, { signal });
  window.addEventListener('pageshow', restore, { signal });
  window.addEventListener('focus', restore, { signal });
  window.addEventListener('pokedeck:safearea', refresh, { signal });
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(refresh) : undefined;
  observer?.observe(probe);
  signal.addEventListener('abort', () => {
    cancel();
    observer?.disconnect();
  }, { once: true });
}
