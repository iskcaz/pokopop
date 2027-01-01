// Shared 120 Hz envelope for the dock and the smaller "continue" key.
export type VoicePhase = 'idle' | 'listening' | 'cancelling' | 'transcribing';
export type VoiceStyle = 'auto' | 'native' | 'island';

const unit = (x: number) => Math.max(0, Math.min(1, x));
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const nativeShape = [.28, .65, 1, .55, .8, .33];
const nativeDelay = [22, 14, 2, 0, 10, 18];
const stillTrace = [3,5,9,5,13,21,12,25,31,17,10,15,6,4,7,4,6,15,10,24,19,14,26,10,7,3,5,10,17,7,12,5,3];
const traceBars = stillTrace.length;

function ease(t: number) {
  const x = unit(t);
  return x * x * (3 - 2 * x);
}

export class VoiceFeedback {
  phase: VoicePhase = 'idle';
  open = 0;
  cancel = 0;
  busy = 0;
  elapsed = 0;
  reduced = false;
  transcribingFor = 0;
  private startedAt: number | null = null;
  private velocity = 0;
  private level: number | null = null;
  private sampleAge = 0;
  private readonly envelope = new Float32Array((traceBars - 1) * 2 + 1);
  private syllables = 0;
  private duration = 0;
  private remaining = 0;
  private accent = 0;

  sample(level: number) {
    if (!Number.isFinite(level)) return;
    if (this.level === null) this.envelope.fill(0);
    this.level = unit(level);
    this.sampleAge = 0;
  }

  resetMeter() {
    this.startedAt = null;
    this.level = null;
    this.envelope.fill(0);
    this.remaining = this.syllables = 0;
  }

  // Engines without meters get short irregular clusters separated by a breath.
  private fallback(dt: number) {
    this.remaining -= dt;
    if (this.remaining <= 0) {
      if (!this.syllables) this.syllables = 3 + Math.floor(Math.random() * 5);
      const pause = --this.syllables === 0;
      this.duration = this.remaining = pause ? .19 + Math.random() * .18 : .12 + Math.random() * .15;
      this.accent = pause ? 0 : .38 + Math.random() * .55;
    }
    const t = 1 - this.remaining / this.duration;
    return .07 + this.accent * ease(t * 4) * ease((1 - t) * 1.4);
  }

  get energy() { return this.envelope[0]! }

  get timeLabel() {
    const seconds = Math.floor(this.elapsed);
    return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
  }

  // Interleave two halves of the signal history. The island reads it in
  // chronological order, while the six wider bars lead from the center.
  amplitude(i: number, side: number) {
    if (this.reduced) return .52;
    return this.envelope[i * 4 + (side < 0 ? 0 : 2)]!;
  }

  step(dt: number, phase: VoicePhase, reduced: boolean, launching: boolean, now = performance.now()) {
    this.reduced = reduced;
    const active = phase !== 'idle';
    if (!active && !this.open) return;
    // The animation loop clamps dt when frames drop. Use the monotonic
    // clock for duration, even across a cancelled-then-resumed gesture.
    if (active && this.startedAt === null) {
      this.startedAt = now;
      this.transcribingFor = this.elapsed = this.busy = this.cancel = 0;
    }
    if (active && this.startedAt !== null && this.phase !== 'transcribing') {
      this.elapsed = Math.max(0, now - this.startedAt) / 1000;
    }
    if (phase === 'transcribing') this.transcribingFor += dt;
    if (!active && this.phase !== 'idle') this.resetMeter();
    this.phase = phase;

    if (reduced || launching) {
      this.velocity = 0;
      this.open = active ? 1 : 0;
    } else {
      const target = active ? 1 : 0;
      this.velocity += ((target - this.open) * 720 - this.velocity * (active ? 32 : 38)) * dt;
      this.open += this.velocity * dt;
      if (this.open < 0 || (Math.abs(target - this.open) < .001 && Math.abs(this.velocity) < .03)) {
        this.open = target;
        this.velocity = 0;
      }
    }
    if (!this.open) this.cancel = this.busy = 0;
    if (!active) return;
    const response = reduced ? 1 : 1 - Math.exp(-dt * 27);
    this.cancel = mix(this.cancel, Number(phase === 'cancelling'), response);
    this.busy = mix(this.busy, Number(phase === 'transcribing'), response);
    if (reduced || phase === 'transcribing') return;

    this.sampleAge += dt;
    // An observed zero is silence. If the native stream stalls, decay to silence
    // instead of inventing speech or displaying its last peak indefinitely.
    const target = this.level === null ? this.fallback(dt)
      : this.sampleAge > .28 ? 0 : Math.pow(this.level, .78);
    const energy = this.energy;
    this.envelope.copyWithin(1, 0, -1);
    this.envelope[0] = mix(energy, target, 1 - Math.exp(-dt * (target > energy ? 48 : 15)));
  }
}

type Context = CanvasRenderingContext2D;
type Theme = {
  dark: boolean;
  transcript: string;
  style?: VoiceStyle;
  bottom?: number;
  partial?: string;
  minimal?: boolean;
  button?: boolean;
};

function label(ctx: Context, text: string, x: number, color: string, size: number, mono = false) {
  ctx.fillStyle = color;
  ctx.font = '560 ' + size + 'px ' + (mono ? 'ui-monospace, "SF Mono", Menlo, monospace' : '"PingFang SC", system-ui, sans-serif');
  ctx.fillText(text, x, 1, mono ? 57 : 110);
}

function dot(ctx: Context, x: number, radius: number, color: string) {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(x, 0, radius, 0, Math.PI * 2);
  ctx.fill();
}

function sound(ctx: Context, state: VoiceFeedback, island: boolean, ink: string, bars: string) {
  if (island) {
    dot(ctx, -145, 6, '#ff3b30');
    label(ctx, state.timeLabel, -104, ink, 18, true);
  } else {
    ctx.fillStyle = bars;
    ctx.save();
    ctx.globalAlpha *= .2;
    ctx.fillRect(-9, -10, 1, 20);
    ctx.restore();
  }
  const count = island ? traceBars : nativeShape.length;
  ctx.lineWidth = island ? 2 : 5;
  ctx.strokeStyle = bars;
  for (let i = 0; i < count; i++) {
    const offset = island ? traceBars - 1 - i : nativeDelay[i]!;
    const amplitude = state.amplitude(Math.floor(offset / 2), offset % 2 ? 1 : -1);
    const shape = island ? 1 : nativeShape[i]!;
    const x = island ? -64 + i * 4.5 : -81 + i * 10;
    const half = island && state.reduced ? (stillTrace[i]! - 2) / 2 : .25 + (island ? 15 : 13) * amplitude * shape;
    ctx.beginPath();
    ctx.moveTo(x, -half);
    ctx.lineTo(x, half);
    ctx.stroke();
  }

  const arrow = island ? 100 : 15;
  ctx.strokeStyle = ink;
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.moveTo(arrow - 4.5, -1);
  ctx.lineTo(arrow, -5.5);
  ctx.lineTo(arrow + 4.5, -1);
  ctx.moveTo(arrow, -5);
  ctx.lineTo(arrow, 5);
  ctx.stroke();
  label(ctx, '上滑取消', arrow + 40, ink, island ? 13 : 14);
}

function cancellation(ctx: Context, island: boolean, dark: boolean) {
  const x = island ? -39 : -46;
  if (!island) dot(ctx, x, 19.5, '#d94b40');
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 2.3;
  ctx.beginPath();
  ctx.moveTo(x - 5.5, -5.5); ctx.lineTo(x + 5.5, 5.5);
  ctx.moveTo(x + 5.5, -5.5); ctx.lineTo(x - 5.5, 5.5);
  ctx.stroke();
  label(ctx, '松手取消', island ? 15 : 21, island ? '#fff' : dark ? '#ffab95' : '#b63731', 17);
}

function transcription(ctx: Context, state: VoiceFeedback, island: boolean, ink: string, text: string) {
  if (island) {
    label(ctx, state.timeLabel, -79, '#bdbdc3', 16, true);
    ctx.fillStyle = '#ffffff35';
    ctx.fillRect(-45, -10, 1, 20);
  }
  for (let i = 0; i < 3; i++) {
    ctx.save();
    ctx.globalAlpha *= state.reduced ? 1 - i * .3 : .65 + .35 * Math.cos(state.transcribingFor * 6 - i * 1.6);
    dot(ctx, (island ? -26 : -57) + 10 * i, 3, ink);
    ctx.restore();
  }
  label(ctx, text, island ? 55 : 22, ink, 16);
}

function partialText(ctx: Context, words: string, island: boolean, ink: string, fill: string, cancel: boolean, busy: boolean) {
  ctx.save();
  if (cancel) ctx.globalAlpha *= .64;
  ctx.font = '540 ' + (island ? 17 : 18) + 'px "PingFang SC", system-ui, sans-serif';
  const line = words.replace(/\s+/g, ' ').trim() + (busy ? '…' : '');
  const width = Math.min(300, ctx.measureText(line).width);
  ctx.fillStyle = fill;
  ctx.beginPath();
  ctx.roundRect(-width / 2 - 23, -26.5, width + 46, 53, island ? 22 : [20, 20, 20, 6]);
  ctx.fill();
  // Keep the latest words visible without altering the underlying draft.
  ctx.beginPath();
  ctx.rect(-width / 2 - 2, -18, width + 11, 36);
  ctx.clip();
  ctx.fillStyle = ink;
  ctx.textAlign = 'right';
  ctx.fillText(line, width / 2 - 2, 1);
  if (!busy) ctx.fillRect(width / 2 + 2, -10, 2, 20);
  ctx.restore();
}

export function drawVoice(ctx: Context, state: VoiceFeedback, dock: number, theme: Theme) {
  if (!state.open) return;
  const { dark, style = 'auto', transcript, bottom = 759 + dock, partial } = theme;
  const island = style === 'auto' ? dark : style === 'island';
  const cancel = state.cancel > .45;
  const busy = !cancel && state.busy > .45;
  const ink = island ? '#fafafa' : dark ? '#f8f7f4' : '#393736';
  const bars = island ? '#e9e9ec' : dark ? '#d9d6d2' : '#696762';
  const background = island ? '#1c1c1ffc' : dark ? '#303034f5' : '#faf9f6f2';
  const height = island ? cancel ? 56 : 62 : 60;
  const width = island ? cancel ? 164 : busy ? 238 : 346 : cancel ? 171 : busy ? 174 : 224;
  ctx.save();
  ctx.translate(195, bottom);
  const travel = unit(state.open);
  ctx.globalAlpha *= ease(travel);
  ctx.scale(.94 + .06 * travel, .94 + .06 * travel);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.fillStyle = island && cancel ? '#c5463e' : background;
  ctx.beginPath();
  ctx.roundRect(-width / 2, -height, width, height, height / 2);
  if (island) ctx.shadowColor = 'transparent';
  else {
    ctx.shadowColor = '#24120526';
    ctx.shadowBlur = 10;
    ctx.shadowOffsetY = 5;
  }
  ctx.fill();
  ctx.shadowColor = 'transparent';
  ctx.lineWidth = 1;
  ctx.strokeStyle = dark || island ? '#ffffff1f' : '#ffffff55';
  ctx.stroke();
  ctx.translate(0, -height / 2);
  if (cancel) cancellation(ctx, island, dark);
  else if (busy) transcription(ctx, state, island, ink, transcript);
  else sound(ctx, state, island, ink, bars);
  if (partial) {
    ctx.translate(0, -height / 2 - 11 - 26.5);
    partialText(ctx, partial, island, ink, island ? '#2a292cef' : background, cancel, busy);
  }
  ctx.restore();
}
