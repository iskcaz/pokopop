import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindSleepDrag } from './sleep-drag.js';

function setup() {
  vi.useFakeTimers();
  const win = new EventTarget();
  vi.stubGlobal('window', win);
  const list = new EventTarget() as HTMLElement;
  const source = {
    classList: { add: vi.fn(), remove: vi.fn() },
    setPointerCapture: vi.fn(),
    hasPointerCapture: vi.fn(() => false),
    releasePointerCapture: vi.fn(),
  };
  const zone = {
    getBoundingClientRect: () => ({ left: 15, right: 140, top: 600, bottom: 645 }),
    classList: { toggle: vi.fn(), remove: vi.fn() },
  } as unknown as HTMLElement;
  const hint = { textContent: '' } as HTMLElement;
  const controller = new AbortController();
  const drop = vi.fn(), lift = vi.fn();
  const drag = bindSleepDrag(list, zone, hint, controller.signal, lift);
  const down = (pointerType = 'touch') => {
    win.dispatchEvent(new Event('pointerdown'));
    drag.start({
      currentTarget: source, clientX: 80, clientY: 210, pointerId: 2,
      isPrimary: true, button: 0, pointerType,
    } as unknown as PointerEvent, drop);
  };
  const point = (type: string, x: number, y: number, id = 2) => win.dispatchEvent(
    Object.assign(new Event(type), { clientX: x, clientY: y, pointerId: id }),
  );
  const nativeMove = () => list.dispatchEvent(new Event('touchmove', { cancelable: true }));
  const click = (detail: number) => list.dispatchEvent(Object.assign(new Event('click', { cancelable: true }), { detail }));
  return { down, point, nativeMove, click, drag, controller, hint, drop, lift, source };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('picker sleep drag', () => {
  it('leaves taps, small tremors and ordinary vertical scrolling to the browser', () => {
    const s = setup();
    s.down();
    s.point('pointermove', 81, 215);
    s.point('pointerup', 81, 215);
    expect(s.click(1)).toBe(true);
    s.down();
    s.point('pointermove', 80, 240);
    expect(s.nativeMove()).toBe(true);
    vi.advanceTimersByTime(500);
    s.point('pointerup', 80, 620);
    expect(s.lift).not.toHaveBeenCalled();
    expect(s.drop).not.toHaveBeenCalled();
  });

  it('suppresses just the trailing pointer click when a long press ends without dragging', () => {
    const s = setup();
    s.down();
    vi.advanceTimersByTime(350);
    s.point('pointerup', 80, 210);
    expect(s.lift).toHaveBeenCalledOnce();
    expect(s.drop).not.toHaveBeenCalled();
    expect(s.click(0)).toBe(true);
    expect(s.click(1)).toBe(false);
    expect(s.click(1)).toBe(true);
  });

  it('releases a held pointer once on cancel and leaves an uncaptured pointer alone', () => {
    const s = setup();
    s.down('mouse');
    s.point('pointermove', 80, 615);
    expect(s.source.setPointerCapture).toHaveBeenCalledWith(2);
    s.source.hasPointerCapture.mockReturnValueOnce(true);
    s.drag.cancel();
    s.drag.cancel();
    s.down();
    s.drag.cancel();
    expect(s.source.releasePointerCapture).toHaveBeenCalledExactlyOnceWith(2);
    expect(s.hint.textContent).toBe('');
    expect(s.drop).not.toHaveBeenCalled();
  });

  it('clears a touch hold even if the browser loses implicit capture during release', () => {
    const s = setup();
    s.down();
    vi.advanceTimersByTime(350);
    s.source.hasPointerCapture.mockReturnValueOnce(true);
    s.source.releasePointerCapture.mockImplementationOnce(() => { throw new Error('NotFoundError'); });
    expect(() => s.drag.cancel()).not.toThrow();
    expect(s.source.releasePointerCapture).toHaveBeenCalledWith(2);
    expect(s.hint.textContent).toBe('');
    expect(s.nativeMove()).toBe(true);
  });

  it('takes over scrolling only after a stationary hold and drops once on release', () => {
    const s = setup();
    s.down();
    vi.advanceTimersByTime(349);
    expect(s.nativeMove()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(s.nativeMove()).toBe(false);
    s.point('pointermove', 80, 615);
    expect(s.hint.textContent).toBe('松手休眠');
    expect(s.drop).not.toHaveBeenCalled();
    s.point('pointerup', 80, 615, 3);
    expect(s.drop).not.toHaveBeenCalled();
    s.point('pointerup', 80, 615);
    s.point('pointerup', 80, 615);
    expect(s.drop).toHaveBeenCalledTimes(1);
    expect(s.hint.textContent).toBe('');
    expect(s.nativeMove()).toBe(true);
  });

  it('allows immediate mouse drag, verifies both release coordinates and suppresses the trailing click only', () => {
    const s = setup();
    for (const [x, y] of [[141, 620], [80, 646], [80, 599], [14, 610]] as const) {
      s.down('mouse');
      s.point('pointermove', 80, 615);
      expect(s.hint.textContent).toBe('松手休眠');
      s.point('pointerup', x, y);
      expect(s.click(1)).toBe(false);
      expect(s.click(0)).toBe(true);
    }
    expect(s.drop).not.toHaveBeenCalled();
    s.down('mouse');
    s.point('pointerup', 80, 210);
    expect(s.click(1)).toBe(true);
    s.down('mouse');
    s.point('pointermove', 80, 617);
    s.point('pointerup', 80, 620);
    expect(s.drop).toHaveBeenCalledTimes(1);
  });

  it('cleans up on capture loss, cancellation, a new press, a picker reset or unmount', () => {
    const s = setup();
    for (const type of ['lostpointercapture', 'pointercancel', 'pointerdown']) {
      s.down('mouse');
      s.point('pointermove', 80, 615);
      s.point(type, 80, 616);
      s.point('pointerup', 80, 617);
      expect(s.hint.textContent).toBe('');
    }
    s.down();
    s.drag.cancel();
    s.down();
    s.controller.abort();
    vi.advanceTimersByTime(500);
    expect(s.hint.textContent).toBe('');
    expect(s.drop).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
