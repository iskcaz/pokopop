import { describe, expect, it } from 'vitest';
import { VoiceFeedback, drawVoice, type VoicePhase } from './voice-feedback.js';

function advance(fx: VoiceFeedback, phase: VoicePhase, frames: number, reduced = false) {
  for (let i = 0; i < frames; i++) fx.step(1 / 120, phase, reduced, false);
}

describe('microphone feedback', () => {
  it('propagates a real syllable from the center to the edges and decays on a stalled meter', () => {
    const fx = new VoiceFeedback();
    fx.sample(1.5);
    advance(fx, 'listening', 6);
    expect(fx.energy).toBeGreaterThan(.85);
    expect(fx.amplitude(10, 1)).toBe(0);
    advance(fx, 'listening', 48);
    for (const side of [-1, 1]) {
      for (let i = 0; i < 11; i++) {
        expect(fx.amplitude(i, side)).toBeGreaterThan(0);
        expect(fx.amplitude(i, side)).toBeLessThanOrEqual(1);
      }
    }
    advance(fx, 'listening', 90);
    expect(fx.energy).toBeLessThan(.001);
  });

  it('distinguishes real silence from missing samples, including the first sample of a press', () => {
    const fx = new VoiceFeedback();
    advance(fx, 'listening', 10);
    expect(fx.energy).toBeGreaterThan(0);
    fx.sample(0);
    fx.sample(NaN);
    advance(fx, 'listening', 60);
    expect(fx.energy).toBe(0);
    advance(fx, 'idle', 40);
    advance(fx, 'listening', 10);
    expect(fx.energy).toBeGreaterThan(0);
  });

  it('reverses cancellation, contracts on release and immediately yields to a new aim or flight', () => {
    const fx = new VoiceFeedback();
    advance(fx, 'listening', 40);
    advance(fx, 'cancelling', 12);
    expect(fx.cancel).toBeGreaterThan(.9);
    advance(fx, 'listening', 20);
    expect(fx.cancel).toBeLessThan(.02);
    advance(fx, 'transcribing', 12);
    expect(fx.busy).toBeGreaterThan(.9);
    advance(fx, 'idle', 4);
    expect(fx.open).toBeGreaterThan(0);
    expect(fx.open).toBeLessThan(1);
    fx.step(1 / 120, 'idle', false, true);
    expect(fx.open).toBe(0);
    expect(fx.busy).toBe(0);
  });

  it('snaps to each state with a fixed waveform under reduced motion', () => {
    const fx = new VoiceFeedback();
    advance(fx, 'listening', 1, true);
    expect(fx.open).toBe(1);
    const initial = fx.amplitude(0, 1);
    fx.sample(1);
    advance(fx, 'listening', 24, true);
    expect(fx.amplitude(0, 1)).toBe(initial);
    advance(fx, 'cancelling', 1, true);
    expect(fx.cancel).toBe(1);
    advance(fx, 'listening', 1, true);
    expect(fx.cancel).toBe(0);
    advance(fx, 'transcribing', 1, true);
    expect(fx.busy).toBe(1);
    advance(fx, 'idle', 1, true);
    expect(fx.open).toBe(0);
  });

  it('draws both entry points with finite geometry through quick reversals', () => {
    const ctx = new Proxy({}, {
      get: (_, key) => key === 'createLinearGradient' ? () => ({addColorStop() {}})
        : (...args: unknown[]) => {
          if (args.some(arg => typeof arg === 'number' && !Number.isFinite(arg))) throw Error(String(key));
        },
    }) as CanvasRenderingContext2D;
    for (const button of [true, false]) {
      const fx = new VoiceFeedback();
      const render = () => drawVoice(ctx, fx, -98, { minimal: button, dark: !button, button, transcript: '电脑转写中' });
      render();
      for (const phase of ['listening', 'cancelling', 'listening', 'transcribing', 'idle'] as const) {
        for (let i = 0; i < 24; i++) {
          advance(fx, phase, 1);
          render();
        }
      }
    }
  });
});

// Record drawing commands, not microphone input. The two styles have different
// numbers of sound strokes and only the recorder style has a clock.
function render(fx: VoiceFeedback, style: 'auto' | 'native' | 'island', dark: boolean, partial = '') {
  const lines: number[] = [], labels: string[] = [], dots: string[] = [];
  const panels: number[][] = [];
  const context = {
    globalAlpha: 1, fillStyle: '', strokeStyle: '', lineWidth: 1,
    beginPath() {}, stroke() {}, fill() {}, fillRect() {}, rect() {}, clip() {},
    translate() {}, scale() {}, save() {}, restore() {}, lineTo() {},
    arc() { dots.push(this.fillStyle) },
    moveTo(_: number, y: number) {
      if (this.lineWidth === 5 || this.lineWidth === 2) lines.push(-y);
    },
    roundRect(_: number, y: number, w: number, h: number) { panels.push([y, w, h]) },
    measureText(text: string) { return {width: text.length * 18} },
    fillText(text: string) { labels.push(text) },
  };
  drawVoice(context as unknown as CanvasRenderingContext2D, fx, 0, {
    dark, style, partial, bottom: 711, transcript: '电脑转写中',
  });
  return { lines, labels, dots, panels };
}

describe('V2 microphone styles', () => {
  it('resolves auto by daylight and respects either manual override', () => {
    const fx = new VoiceFeedback();
    advance(fx, 'listening', 40);
    for (const style of ['auto', 'native', 'island'] as const) {
      for (const dark of [false, true]) {
        const island = style === 'island' || (style === 'auto' && dark);
        const draw = render(fx, style, dark);
        expect(draw.lines).toHaveLength(island ? 33 : 6);
        expect(draw.dots).toEqual(island ? ['#ff3b30'] : []);
        expect(draw.labels).toContain('上滑取消');
        expect(draw.panels[0]).toEqual(island ? [-62, 346, 62] : [-60, 224, 60]);
      }
    }
  });

  it('uses elapsed wall time across dropped frames, slide reversals and transcription', () => {
    const fx = new VoiceFeedback();
    const at = (phase: VoicePhase, ms: number) => fx.step(1 / 120, phase, true, false, ms);
    at('listening', 1200);
    expect(fx.timeLabel).toBe('0:00');
    at('listening', 4430);
    expect(render(fx, 'island', true).labels).toContain('0:03');
    at('cancelling', 4580);
    for (const style of ['native', 'island'] as const) {
      expect(render(fx, style, false).labels).toEqual(['松手取消']);
    }
    at('listening', 61000);
    expect(fx.timeLabel).toBe('0:59');
    at('transcribing', 62400);
    at('transcribing', 70400);
    const island = render(fx, 'island', false);
    expect(island.labels).toEqual(['1:01', '电脑转写中']);
    expect(island.dots).toHaveLength(3);
    const native = render(fx, 'native', true);
    expect(native.labels).toEqual(['电脑转写中']);
    expect(native.dots).toHaveLength(3);
    at('idle', 70500);
    expect(render(fx, 'island', true).panels).toHaveLength(0);
    at('listening', 70800);
    expect(fx.timeLabel).toBe('0:00');
  });

  it('drives both sets of sound strokes from 55ms samples and settles at a silent baseline', () => {
    const fx = new VoiceFeedback();
    const meter = (level: number) => {
      for (let i = 0; i < 22; i++) {
        fx.sample(level);
        advance(fx, 'listening', i % 5 < 3 ? 7 : 6);
      }
      return [render(fx, 'native', true).lines, render(fx, 'island', false).lines];
    };
    const silent = meter(0);
    const speaking = meter(.8);
    const quiet = meter(0);
    for (const style of [0, 1]) {
      expect(Math.max(...silent[style]!)).toBeLessThan(1);
      expect(Math.max(...speaking[style]!)).toBeGreaterThan(10);
      expect(Math.max(...quiet[style]!)).toBeLessThan(1);
    }
  });

  it('fits long temporary text within a phone and keeps a stable waveform under reduced motion', () => {
    const fx = new VoiceFeedback();
    advance(fx, 'listening', 1, true);
    for (const style of ['native', 'island'] as const) {
      const first = render(fx, style, true, '一'.repeat(120));
      expect(first.panels[1]?.[1]).toBeLessThan(366);
      fx.sample(.95);
      advance(fx, 'listening', 15, true);
      expect(render(fx, style, true).lines).toEqual(first.lines);
    }
  });
});
