import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSafeAreaReader, watchSafeArea } from './safe-area.js';

const ios = { getPlatform: () => 'ios' };
const zero = { top: 0, bottom: 0 };
const portraitInsets = { top: 59, bottom: 34 };

it('uses Android insets per edge without carrying stale bars across rotation or into a browser', () => {
  const android = { getPlatform: () => 'android' };
  const read = createSafeAreaReader();
  expect(read('0px', '20px', { top: 27, bottom: 16 }, android, true)).toEqual({ top: 27, bottom: 20 });
  expect(read('12px', '0px', { top: 0, bottom: 8 }, android, false)).toEqual({ top: 12, bottom: 8 });
  expect(read('0px', '0px', zero, android, true)).toEqual(zero);
  expect(read('0px', '0px', portraitInsets, { getPlatform: () => 'web' }, true)).toEqual(zero);
});

describe('safe area on a resumed WKWebView', () => {
  it('keeps both edges positive across a zero frame and accepts later smaller valid values', () => {
    const read = createSafeAreaReader();
    expect(read('59px', '0px', { top: 0, bottom: 34 }, ios, true)).toEqual(portraitInsets);
    expect(read('0px', '0px', zero, ios, true)).toEqual(portraitInsets);
    expect(read('0px', '21px', undefined, ios, true)).toEqual({ top: 59, bottom: 21 });
    expect(read('0px', '0px', { top: 47, bottom: 0 }, ios, true)).toEqual({ top: 47, bottom: 21 });
    expect(read('NaN', '-1px', { top: NaN, bottom: Infinity }, ios, true)).toEqual({ top: 47, bottom: 21 });
  });

  it('does not reuse portrait insets on rotation, in the browser, on Android or across mounts', () => {
    const read = createSafeAreaReader();
    expect(read('0px', '0px', portraitInsets, { isNativePlatform: () => true }, true)).toEqual(portraitInsets);
    expect(read('0px', '21px', zero, ios, false)).toEqual({ top: 0, bottom: 21 });
    expect(read('0px', '0px', zero, ios, true)).toEqual(portraitInsets);
    expect(read('0px', '0px', undefined, undefined, true)).toEqual(zero);
    expect(read('0px', '0px', undefined, { getPlatform: () => 'android' }, true)).toEqual(zero);
    expect(createSafeAreaReader()('0px', '0px', zero, ios, true)).toEqual(zero);
  });
});

function setup() {
  vi.useFakeTimers();
  const doc = Object.assign(new EventTarget(), { hidden: true });
  const win = new EventTarget();
  const observe = vi.fn(), disconnect = vi.fn();
  let onChange!: () => void;
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', win);
  vi.stubGlobal('requestAnimationFrame', (fn: () => void) => setTimeout(fn, 16));
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  vi.stubGlobal('ResizeObserver', class {
    constructor(fn: () => void) { onChange = fn; }
    observe = observe;
    disconnect = disconnect;
  });
  const controller = new AbortController();
  const probe = {} as Element;
  const resize = vi.fn();
  watchSafeArea(probe, resize, controller.signal);
  return { doc, win, observe, disconnect, onChange, controller, probe, resize };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('safe area observers', () => {
  it('skips hidden frames, checks immediately and at rAF / 120 / 400 ms, then responds to late inset changes', () => {
    const s = setup();
    expect(s.observe).toHaveBeenCalledWith(s.probe);
    s.win.dispatchEvent(new Event('focus'));
    s.win.dispatchEvent(new Event('pokedeck:safearea'));
    s.onChange();
    expect(s.resize).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    s.doc.hidden = false;
    s.doc.dispatchEvent(new Event('visibilitychange'));
    expect(s.resize).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(16);
    expect(s.resize).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(104);
    expect(s.resize).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(280);
    expect(s.resize).toHaveBeenCalledTimes(4);
    s.win.dispatchEvent(new Event('pokedeck:safearea'));
    s.onChange();
    expect(s.resize).toHaveBeenCalledTimes(6);
    s.controller.abort();
  });

  it('coalesces resume timers and cleans up pending work on hide or unmount', () => {
    const s = setup();
    s.doc.hidden = false;
    s.win.dispatchEvent(new Event('pageshow'));
    s.win.dispatchEvent(new Event('focus'));
    expect(s.resize).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(3);
    s.doc.hidden = true;
    s.doc.dispatchEvent(new Event('visibilitychange'));
    expect(vi.getTimerCount()).toBe(0);
    s.doc.hidden = false;
    s.win.dispatchEvent(new Event('pageshow'));
    s.controller.abort();
    expect(s.disconnect).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    s.onChange();
    s.win.dispatchEvent(new Event('focus'));
    s.win.dispatchEvent(new Event('pokedeck:safearea'));
    expect(s.resize).toHaveBeenCalledTimes(3);
  });
});
