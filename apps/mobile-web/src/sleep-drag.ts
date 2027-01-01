interface Press {
  source: HTMLButtonElement;
  id: number;
  x: number;
  y: number;
  mouse: boolean;
  lifted: boolean;
  moved: boolean;
  drop: () => void;
}

// Bind only to awake rows outside management mode. Until a stationary hold succeeds,
// the browser owns vertical scrolling and produces ordinary taps.
export function bindSleepDrag(
  list: HTMLElement, zone: HTMLElement, hint: HTMLElement, signal: AbortSignal, onLift: () => void,
) {
  let press: Press | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let suppressClick = false;

  function cancel() {
    if (!press) return;
    const { source, id } = press;
    press = undefined;
    clearTimeout(timer);
    try {
      if (source.hasPointerCapture(id)) source.releasePointerCapture(id);
    } catch { /* the browser may already have released the pointer */ }
    source.classList.remove('drag-source');
    zone.classList.remove('drop-ready');
    hint.textContent = '';
  }
  function lift() {
    if (!press) return;
    press.lifted = true;
    suppressClick = true;
    press.source.classList.add('drag-source');
    hint.textContent = '拖到这里休眠';
    onLift();
  }
  function start(e: PointerEvent, drop: () => void) {
    if (!e.isPrimary || e.button !== 0) return;
    const mouse = e.pointerType === 'mouse';
    press = {
      source: e.currentTarget as HTMLButtonElement, id: e.pointerId, x: e.clientX, y: e.clientY,
      mouse, lifted: false, moved: false, drop,
    };
    if (!mouse) timer = setTimeout(lift, 350);
  }
  function overZone(e: PointerEvent) {
    const r = zone.getBoundingClientRect();
    return e.clientX >= r.left && e.clientX < r.right && e.clientY >= r.top && e.clientY < r.bottom;
  }

  window.addEventListener('pointerdown', () => {
    cancel();
    suppressClick = false;
  }, { capture: true, signal });
  // A captured pointer alone cannot stop native scrolling on iOS. Only block the
  // first and subsequent touch moves after lifting, never the initial touchstart.
  list.addEventListener('touchmove', e => {
    if (press?.lifted && !press.mouse && e.cancelable) e.preventDefault();
  }, { passive: false, signal });
  list.addEventListener('contextmenu', e => { if (press) e.preventDefault(); }, { signal });
  window.addEventListener('pointermove', e => {
    if (!press || press.id !== e.pointerId) return;
    if (!press.moved) {
      if (Math.hypot(e.clientX - press.x, e.clientY - press.y) < 8) return;
      if (!press.mouse && !press.lifted) return cancel();
      press.moved = true;
      if (press.mouse) {
        try { press.source.setPointerCapture(e.pointerId); } catch { /* already released */ }
        lift();
      }
    }
    const over = overZone(e);
    zone.classList.toggle('drop-ready', over);
    const message = over ? '松手休眠' : '拖到这里休眠';
    if (hint.textContent !== message) hint.textContent = message;
  }, { signal });
  window.addEventListener('pointerup', e => {
    if (!press || press.id !== e.pointerId) return;
    const drop = press.moved && overZone(e) ? press.drop : null;
    cancel();
    drop?.();
  }, { signal });
  function interrupt(e: PointerEvent) {
    if (press?.id === e.pointerId) cancel();
  }
  window.addEventListener('pointercancel', interrupt, { signal });
  window.addEventListener('lostpointercapture', interrupt, { signal });
  // Even a stationary long press can end with a click on its source.
  list.addEventListener('click', e => {
    if (suppressClick && e.detail !== 0) {
      suppressClick = false;
      e.preventDefault();
      e.stopPropagation();
    }
  }, { capture: true, signal });
  signal.addEventListener('abort', cancel, { once: true });
  return { start, cancel };
}
