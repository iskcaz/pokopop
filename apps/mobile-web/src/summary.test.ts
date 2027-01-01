import { afterEach, describe, expect, it, vi } from 'vitest';
import { demoSummary, drawSummaries, residentTaps, shouldLift, summaryText } from './summary.js';

describe('resident gestures', () => {
  afterEach(() => vi.useRealTimers());

  it('waits for a second tap and never focuses the desktop on a double tap, even at 340ms', () => {
    vi.useFakeTimers();
    const a = { brand: 'Codex' }, single = vi.fn(), double = vi.fn();
    const taps = residentTaps(single, double);
    taps.tap(a, 0);
    vi.advanceTimersByTime(340);
    taps.tap(a, 340);
    vi.runAllTimers();
    expect(single).not.toHaveBeenCalled();
    expect(double).toHaveBeenCalledExactlyOnceWith(a);
    taps.tap(a, 500);
    vi.advanceTimersByTime(341);
    expect(single).toHaveBeenCalledExactlyOnceWith(a);
  });

  it('keeps different brands on the same portrait separate and cancels delayed work on drag/blur', () => {
    vi.useFakeTimers();
    const a = { brand: 'Codex' }, b = { brand: 'ChatGPT' };
    const single = vi.fn(), double = vi.fn(), taps = residentTaps(single, double);
    taps.tap(a, 100);
    taps.tap(b, 200);
    taps.tap(b, 541); // timer delayed by a busy frame
    taps.cancel();
    vi.runAllTimers();
    expect(single.mock.calls).toEqual([[a], [b]]);
    expect(double).not.toHaveBeenCalled();
  });

  it('starts dragging at six pixels or after 170ms, including a stationary long press', () => {
    const start = { x: 10, y: 20 };
    expect(shouldLift(start, { x: 15, y: 22 }, 100, 270)).toBe(false);
    expect(shouldLift(start, { x: 10, y: 14 }, 100, 110)).toBe(true);
    expect(shouldLift(start, { x: 15, y: 24 }, 100, 110)).toBe(true);
    expect(shouldLift(start, start, 100, 271)).toBe(true);
  });
});

const actor = (brand = 'Codex', x = 130, y = 440) => ({
  x, y, brand, id: '1', state: 'work' as const, seated: true, size: 85, completedBadge: false,
  tasks: [
    { taskId: '1', updatedAt: 1, activitySummary: '  核对会话切换逻辑  ' },
    { taskId: '2', updatedAt: 3, activitySummary: '测试连发' },
    { taskId: '3', updatedAt: 2, activitySummary: '已打开文档' },
  ],
});

describe('live signs', () => {
  it('prefers the selected task, then latest activity, then the display title and status', () => {
    const a = actor();
    expect(summaryText(a, '界面联调')).toBe('核对会话切换逻辑');
    a.tasks[0]!.activitySummary = '  ';
    expect(summaryText(a, '界面联调')).toBe('测试连发');
    a.tasks = [];
    expect(summaryText(a, '界面联调')).toBe('界面联调 · 工作中');
    expect(summaryText({ ...a, state: 'wait' }, '界面联调')).toBe('界面联调 · 待拍板');
    expect(summaryText({ ...a, state: 'idle', completedBadge: true }, '界面联调')).toBe('界面联调 · 完工');
    expect(demoSummary(0)).toContain('底栏间距');
  });

  const scene = {
    clock: 5, dark: false, reduced: false, scale: 1.28, top: 119, bottom: 600,
    roomY: (y: number) => y + 56, title: () => '会话',
  };
  function render(people: ReturnType<typeof actor>[], enabled: string[], options = scene) {
    const signs: { x: number; y: number; w: number; h: number; lines: string[] }[] = [];
    let x = 0, y = 0;
    const ctx = new Proxy({
      measureText: (s: string) => ({ width: Array.from(s).length * 12 }),
      translate: (u: number, v: number) => { x = u; y = v },
      roundRect: (_x: number, _y: number, w: number, h: number) => signs.push({ x, y, w, h, lines: [] }),
      fillText: (s: string) => signs.at(-1)!.lines.push(s),
    }, { get: (target, prop) => Reflect.get(target, prop) ?? (() => undefined) });
    drawSummaries(ctx as unknown as CanvasRenderingContext2D, people, new Set(enabled), options);
    return signs;
  }

  it('lifts only the hit sign 2–3px, keeps its text and respects reduced motion', () => {
    const a = { ...actor(), summaryPulse: 4.875 };
    const people = [a, actor('ChatGPT', 260)];
    const lifted = render(people, ['Codex']);
    const quiet = render(people, ['Codex'], { ...scene, dark: true, reduced: true });
    expect(lifted).toHaveLength(1);
    expect(lifted[0]!.lines).toEqual(quiet[0]!.lines);
    expect(quiet[0]!.y - lifted[0]!.y).toBeCloseTo(2.8);
  });

  it('stays centered above its owner as another resident crosses the sign, even with a second sign open', () => {
    const owner = actor(), neighbor = actor('Gemini', 291);
    const enabled = [owner.brand, neighbor.brand];
    const baseline = render([owner, neighbor], enabled);
    const sign = baseline[0]!;
    expect(sign.x + sign.w / 2).toBe(owner.x);
    expect(sign.y + sign.h + 6).toBeCloseTo(scene.roomY(owner.y) - owner.size * scene.scale);
    for (const x of [30, 90, 130, 156, 202, 275, 350]) {
      const passer = { ...actor('ChatGPT', x, 322), seated: false };
      expect(render([passer, owner, neighbor], enabled)).toEqual(baseline);
    }
  });

  it('leaves two open signs centered when their projected heights already clear each other', () => {
    const people = [actor('Gemini', 200, 408), actor('Codex', 130, 440)];
    const signs = render(people, ['Gemini', 'Codex'], { ...scene, roomY: y => y * 1.2 });
    expect(signs.map(s => s.x + s.w / 2)).toEqual([200, 130]);
  });

  it('fits all six signs inside the room, wrapping and eliding long text without covering other signs', () => {
    const people = [[80, 209], [162, 206], [325, 251], [49, 322], [130, 440], [260, 440]]
      .map(([x, y], i) => actor(String(i), x, y));
    for (const a of people) a.tasks[0]!.activitySummary = '测试'.repeat(40);
    const signs = render(people, people.map(a => a.brand));
    expect(signs).toHaveLength(6);
    for (const a of signs) {
      expect(a.lines).toHaveLength(2);
      expect(a.lines[1]).toMatch(/…$/);
      expect(a.x >= 8 && a.x + a.w <= 382 && a.y >= scene.top && a.y + a.h <= scene.bottom).toBe(true);
      for (const b of signs) if (a !== b) {
        expect(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y).toBe(true);
      }
    }
  });
});
