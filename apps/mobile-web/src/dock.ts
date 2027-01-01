export type DockStage = 'idle' | 'review' | 'edit' | 'volley';
type Point = {x: number; y: number};
const idleHeight = 62;
const reviewHeight = 280;
const voiceHeight = 84;
const captionedVoiceHeight = 145;

export function dockLayout(height: number, inset: number, view: DockStage, visibleEdge: number, drawer: boolean) {
  const base = Math.max(12, inset + 4);
  const end = height - base;
  const keyboard = Math.min(end, visibleEdge - 8);
  const top = drawer ? end - 279 - (view === 'idle' ? 74 : 0) : view === 'edit' ? keyboard - 116 :
    end - ({idle:idleHeight,review:reviewHeight,volley:168})[view];
  return { base, top, pouch: end - (view === 'volley' ? 77 : 97) };
}

type StageControls = {
  view: DockStage;
  visibleEdge: number;
  drawerOpen?: boolean;
  recording?: boolean;
  partial?: boolean;
  approvalHeight?: number;
};

export function stageLayout(height: number, safeTop: number, safeBottom: number, controls: StageControls) {
  const { view, visibleEdge, drawerOpen = false, recording, partial, approvalHeight = 0 } = controls;
  const dock = dockLayout(height, safeBottom, view, visibleEdge, drawerOpen);
  // Reserve the one-line dock and both voice bubbles even at rest. In room
  // coordinates y=66 is the header edge and y=553 is the front of the rug.
  const roomFloor = height - dock.base - idleHeight - captionedVoiceHeight;
  const roomScale = Math.max(.42, (roomFloor - safeTop - 66) / (553 - 66));
  const roomOffset = safeTop + 66 * (1 - roomScale);
  // offsetHeight is zero when CSS hides the approval. Voice captions affect
  // paint only. A visible approval also bounds the grid's actual tap targets.
  const approvalTop = dock.top - 9 - approvalHeight;
  const hasApproval = approvalHeight > 0 && !recording;
  const overlayTop = recording ? dock.top - (partial ? captionedVoiceHeight : voiceHeight) :
    hasApproval ? approvalTop : dock.top;
  const stationTop = safeTop + 75;
  const gap = 11; // includes the 9px card entrance animation
  const normalHeight = Math.max(3 * 44 + 2 * 8, height - dock.base - reviewHeight - stationTop - gap);
  const stationHeight = hasApproval
    ? Math.max(0, Math.min(normalHeight, approvalTop - stationTop - gap))
    : normalHeight;
  return { ...dock, roomFloor, roomScale, roomOffset, stationTop, stationHeight, overlayTop };
}

export function residentScale(roomScale: number, size: number) {
  const multiplier = [1, 1.15, 1.28][size] ?? 1;
  return Math.min(1.23, Math.max(.58, roomScale * 1.02) * multiplier, Math.max(.58, roomScale * 1.18));
}

// Opening the drawer restores the loaded toy. Scrolling only previews a
// different toy, and must never change the payload of the next shot.
export function syncToyTray(track: HTMLElement, kind?: number) {
  if (!track.clientWidth) return;
  const items = Array.from(track.querySelectorAll<HTMLButtonElement>('button[data-kind]'));
  if (!items.length) return;
  // #tray is the offset parent, so these distances are unscaled CSS pixels.
  const left = (item: HTMLElement) => item.offsetLeft + (item.offsetWidth - track.clientWidth) / 2;
  const distance = (item: HTMLElement) => Math.abs(left(item) - track.scrollLeft);
  const selected = kind === undefined
    ? items.reduce((a, b) => distance(a) <= distance(b) ? a : b)
    : items.find(item => Number(item.dataset.kind) === kind) ?? items[0]!;
  for (const item of items) item.setAttribute('aria-pressed', String(item === selected));
  if (kind !== undefined) track.scrollLeft = left(selected);
  return selected;
}

// The tap, armed drag, and return-to-origin cases are mutually exclusive.
// Once the user has dragged, lifting over the pouch never counts as a tap.
export function pullState(dx: number, dy: number, moved: boolean, armed: boolean) {
  return {
    moved: moved || Math.hypot(dx,dy) >= 6,
    armed: dy >= 12 || (armed && dy > 6),
  };
}

const unit = (v: number) => Math.min(1, Math.max(0, v));
const smooth = (v: number) => v * v * (3 - 2 * v);
export function foldFrame(ms: number, start: Point, finger: Point, ball: boolean, reduced: boolean) {
  const t = reduced ? 1 : unit(ms / 320);
  const progress = smooth(t);
  // Follow horizontal motion immediately. Only the remaining vertical distance
  // and a small sideways arc depend on how much paper is still unfolded.
  const arc = Math.sin(progress * Math.PI);
  return {
    x: finger.x + (start.x - 195) * (1 - progress) - arc * 22,
    y: start.y + (finger.y - start.y) * progress - arc * 9,
    width: 308 - progress * (ball ? 282 : 268),
    height: 56 - progress * (ball ? 30 : 18),
    crease: smooth(unit((t - .18) / .59)),
    ink: 1 - smooth(unit((t - .16) / .38)),
    angle: ball ? progress * Math.PI : .29 * arc,
    reveal: smooth(unit((t - .63) / .37)),
  };
}

export function drawFold(ctx: CanvasRenderingContext2D, frame: ReturnType<typeof foldFrame>, text: string, ball: boolean) {
  const {x,y,width,height,crease,ink,angle,reveal} = frame;
  if (reveal === 1) return;
  const w=width/2,h=height/2,cut=w*crease;
  ctx.save();
  ctx.translate(x,y);
  ctx.rotate(angle);
  ctx.globalAlpha=1-reveal;
  ctx.fillStyle='#fff9ea';
  ctx.strokeStyle='#ae8054';
  ctx.lineJoin='round';
  ctx.shadowColor='#54261240';ctx.shadowBlur=9;ctx.shadowOffsetY=4;
  ctx.beginPath();
  ctx.moveTo(-w+cut,-h);ctx.lineTo(w-cut,-h);
  ctx.lineTo(w,-h+h*crease);ctx.lineTo(w-cut*.15,h);
  ctx.lineTo(0,h-crease*6);ctx.lineTo(-w+cut*.15,h);
  ctx.lineTo(-w,-h+h*crease);ctx.closePath();ctx.fill();ctx.stroke();
  ctx.shadowColor='transparent';
  ctx.clip();
  if (ink>0) {
    ctx.save();
    ctx.globalAlpha=ink;ctx.fillStyle='#523c2c';ctx.font='550 17px "PingFang SC",system-ui';
    ctx.textBaseline='middle';ctx.textAlign='center';
    ctx.fillText(text.replace(/\s+/g,' ').slice(0,36),0,1,width-20);
    ctx.restore();
  }
  for(const side of [-1,1]){
    ctx.save();ctx.scale(side,1);
    ctx.beginPath();ctx.moveTo(w-cut,-h);ctx.lineTo(w,-h+h*crease);
    ctx.lineTo(w-cut*(ball?.72:1),h);ctx.closePath();
    ctx.fillStyle=side>0?'#dac19e':'#f0dfbc';ctx.fill();ctx.stroke();
    if(ball){
      ctx.beginPath();ctx.moveTo(0,h);ctx.lineTo(w*.54,-h*.35);ctx.lineTo(w,0);
      ctx.strokeStyle='rgba(162,120,82,'+crease+')';ctx.stroke();
    }
    ctx.restore();
  }
  ctx.restore();
}

// A launched message owns its own immutable draft until the matching ACK.
// Subsequent typing and recognition always start in a separate editor.
export function draftBuffer() {
  type Ticket = {text: string; revision: number};
  const parked: string[] = [];
  let pending: Ticket | null = null;
  function park(text: string) {
    if (text.trim()) parked.push(text);
  }
  return {
    park,
    get saved() { return parked.length > 0 },
    resume() { return parked.pop() ?? '' },
    launch(text: string, revision: number) {
      if (pending) throw new Error('Previous draft still in flight');
      pending = { text, revision };
      return pending;
    },
    settle(ticket: Ticket, ok: boolean, revision: number, editorFree: boolean) {
      if (pending !== ticket) return;
      pending = null;
      if (ok) return;
      if (ticket.revision === revision && editorFree) return ticket.text;
      park(ticket.text);
    },
  };
}
