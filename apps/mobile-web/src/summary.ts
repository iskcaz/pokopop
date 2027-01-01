import type { AgentTask } from '@vpad/protocol';
import type { deskState } from './pokedeck-state.js';

type Point = { x: number; y: number };
const doubleTapMs = 340;

export function shouldLift(start: Point, p: Point, startMs: number, nowMs: number) {
  return nowMs - startMs > 170 || Math.hypot(p.x - start.x, p.y - start.y) >= 6;
}

// Only released, unmoved fingers reach tap(). Defer the focus command too,
// so toggling a sign never switches the desktop window behind the user's back.
export function residentTaps<T extends { brand: string }>(single: (a: T) => void, double: (a: T) => void) {
  let pending: { a: T; at: number; timer: ReturnType<typeof setTimeout> } | undefined;
  function cancel() {
    if (pending) clearTimeout(pending.timer);
    pending = undefined;
  }
  function tap(a: T, at: number) {
    const first = pending;
    cancel();
    if (first) {
      if (a.brand === first.a.brand && at >= first.at && at - first.at <= doubleTapMs) {
        double(a);
        return;
      }
      single(first.a);
    }
    pending = { a, at, timer: setTimeout(() => {
      pending = undefined;
      single(a);
    }, doubleTapMs + 1) };
  }
  function commit() {
    const first = pending;
    cancel();
    if (first) single(first.a);
  }
  return { tap, cancel, commit };
}

const demos = [
  '正在检查底栏间距', '正在核对会话切换逻辑', '正在复核合并请求',
  '正在定位接口超时原因', '已整理好三条灵感', '已排好今日待办',
  '已汇总今天的热点', '已标出长文重点', '已核对中英文术语',
  '已对比两轮结果', '已检查组件引用', '本地测试已通过',
];
export const demoSummary = (art: number) => demos[art];

type Activity = Pick<ReturnType<typeof deskState>, 'state' | 'completedBadge'> & {
  id?: string | null;
  tasks: readonly Pick<AgentTask, 'taskId' | 'updatedAt' | 'activitySummary'>[];
};
const labels = { work: '工作中', wait: '待拍板', done: '完工', idle: '空闲', nap: '休息中' };
const colors = { work: '#22b3b7', wait: '#ee9424', done: '#e5b044', idle: '#aaaeb7', nap: '#aaaeb7' };
const stateOf = (a: Activity) => a.completedBadge && a.state === 'idle' ? 'done' : a.state;

export function summaryText(a: Activity, title: string) {
  let recent: Activity['tasks'][number] | undefined;
  for (const task of a.tasks) {
    if (!task.activitySummary?.trim()) continue;
    if (task.taskId === a.id) return task.activitySummary.trim();
    if (!recent || task.updatedAt > recent.updatedAt) recent = task;
  }
  return recent?.activitySummary?.trim() || title + ' · ' + labels[stateOf(a)];
}

type Resident = Activity & Point & { brand: string; size: number; summaryPulse?: number };
type Scene = {
  clock: number; dark: boolean; reduced: boolean; scale: number;
  top: number; bottom: number; roomY: (y: number) => number; title: (a: Resident) => string;
};
type Rect = Point & { w: number; h: number };
type Sign = Rect & { a: Resident; lines: string[] };
const cache = new WeakMap<Resident, { text: string; limit: number; lines: string[]; w: number }>();

function measure(ctx: CanvasRenderingContext2D, a: Resident, title: string, limit: number) {
  const text = summaryText(a, title).replace(/\s+/g, ' ');
  const last = cache.get(a);
  if (last?.text === text && last.limit === limit) return last;
  const width = (s: string) => ctx.measureText(s).width;
  const lines: string[] = [];
  const chars = Array.from(text);
  // Balance short Chinese summaries instead of leaving one glyph on line two.
  const total = width(text);
  const firstLimit = total <= limit ? limit : Math.min(limit, total / 2 + 6);
  for (let i = 0; i < 2 && chars.length; i++) {
    const available = i ? limit : firstLimit;
    let n = 1;
    while (n < chars.length && width(chars.slice(0, n + 1).join('')) <= available) n++;
    const clipped = i === 1 && n < chars.length;
    if (clipped) while (n > 0 && width(chars.slice(0, n).join('') + '…') > limit) n--;
    lines.push(chars.splice(0, n).join('').trim() + (clipped ? '…' : ''));
  }
  const layout = { text, limit, lines, w: Math.ceil(Math.max(...lines.map(width))) + 32 };
  cache.set(a, layout);
  return layout;
}

function overlap(x: number, y: number, w: number, h: number, b: Rect) {
  return Math.max(0, Math.min(x + w, b.x + b.w) - Math.max(x, b.x)) *
    Math.max(0, Math.min(y + h, b.y + b.h) - Math.max(y, b.y));
}

// Two neighbours may be closer together than a sign is wide. Share the
// available space from both edges, keeping pointers in left-to-right order.
function packRows(signs: Sign[]) {
  const sameRow = (a: Sign, b: Sign) => a.y < b.y + b.h + 8 && b.y < a.y + a.h + 8;
  for (let start = 0; start < signs.length;) {
    let end = start + 1;
    while (end < signs.length && end - start < 3 &&
      signs.slice(start, end).every(sign => sameRow(sign, signs[end]!))) end++;
    const row = signs.slice(start, end).sort((a, b) => a.a.x - b.a.x);
    let right = 382;
    for (const sign of row.reverse()) {
      sign.x = Math.min(sign.x, right - sign.w);
      right = sign.x - 5;
    }
    let left = 8;
    for (const sign of row.reverse()) {
      sign.x = Math.max(sign.x, left);
      left = sign.x + sign.w + 5;
    }
    start = end;
  }
}

// Signs are above all residents on #fx. Only other open signs compete
// for space. Leave room for the pointer and the 3px hit response.
function place(sign: Sign, placed: Sign[], scene: Scene) {
  const { x, y, w, h } = sign;
  const xs = [x, 8, 382 - w], ys = [y, scene.top + 3, scene.bottom - h - 5];
  for (const b of placed) {
    xs.push(b.x - w - 5, b.x + b.w + 5);
    ys.push(b.y - h - 9, b.y + b.h + 9);
  }
  let best = Infinity;
  for (const u of xs) for (const v of ys) {
    if (u < 8 || u + w > 382 || v < scene.top + 3 || v + h + 5 > scene.bottom) continue;
    let cost = Math.abs(u - x) + 1.5 * Math.abs(v - y) +
      3 * Math.max(0, u + 12 - sign.a.x, sign.a.x - (u + w - 12));
    if (cost >= best) continue;
    for (const b of placed) cost += 1000 * overlap(u - 4, v - 8, w + 8, h + 16, b);
    if (cost < best) {
      best = cost;
      sign.x = u;
      sign.y = v;
      if (!cost) return;
    }
  }
}

export function drawSummaries(ctx: CanvasRenderingContext2D, people: Resident[], enabled: ReadonlySet<string>, scene: Scene) {
  const { clock, dark, reduced, roomY, scale } = scene;
  const active = people.filter(a => enabled.has(a.brand));
  if (!active.length) return;
  ctx.save();
  ctx.font = '600 11.5px "PingFang SC",system-ui,sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  const signs = active.sort((a, b) => a.y - b.y || a.x - b.x).map(a => {
    const { lines, w } = measure(ctx, a, scene.title(a), active.length >= 3 ? 86 : 112);
    const h = lines.length * 15 + 12;
    const aboveHead = roomY(a.y) - a.size * scale - h - 6;
    const y = Math.max(scene.top + 3, Math.min(aboveHead, scene.bottom - h - 5));
    return { a, lines, w, h, x: a.x - w / 2, y };
  });
  packRows(signs);
  const placed: Sign[] = [];
  for (const sign of signs) {
    place(sign, placed, scene);
    placed.push(sign);
  }
  for (const { a, x, y, w, h, lines } of placed) {
    const age = clock - (a.summaryPulse ?? -1);
    const lift = !reduced && age >= 0 && age < .25 ? 2.8 * Math.sin(age * Math.PI * 4) : 0;
    const tip = Math.max(14, Math.min(w - 14, a.x - x));
    const state = stateOf(a);
    ctx.save();
    ctx.translate(x, y - lift);
    // Solid backing keeps even a bright projectile from showing through the text.
    ctx.fillStyle = dark ? '#2c2b36' : '#fffbf2';
    ctx.shadowColor = dark ? '#0c092768' : '#62361942';
    ctx.shadowOffsetY = 4;
    ctx.shadowBlur = 10;
    ctx.beginPath(); ctx.roundRect(0, 0, w, h, 12); ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.strokeStyle = dark ? '#ffffff38' : '#91633545';
    ctx.lineWidth = 1; ctx.stroke();
    ctx.beginPath(); ctx.moveTo(tip - 5, h - 1); ctx.lineTo(tip, h + 4); ctx.lineTo(tip + 5, h - 1); ctx.fill();
    ctx.fillStyle = colors[state];
    if (state === 'work' && !reduced) {
      ctx.globalAlpha = .17 + .10 * Math.sin(clock * 3.8);
      ctx.beginPath(); ctx.arc(12, 13.5, 6, 0, Math.PI * 2); ctx.fill();
      ctx.globalAlpha = 1;
    }
    ctx.beginPath(); ctx.arc(12, 13.5, 3.4, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = dark ? '#fffaf1' : '#40352e';
    lines.forEach((line, i) => ctx.fillText(line, 22, 14 + i * 15));
    ctx.restore();
  }
  ctx.restore();
}
