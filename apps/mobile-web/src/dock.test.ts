import {describe, expect, it} from 'vitest';
import {dockLayout, draftBuffer, foldFrame, pullState, residentScale, stageLayout, syncToyTray} from './dock.js';

describe('integrated dock',()=>{
  it('positions controls above the gesture inset, replacing the sling when the drawer opens',()=>{
    const layout=(view:Parameters<typeof dockLayout>[2],open=false)=>dockLayout(852,34,view,500,open);
    expect(layout('idle').top).toBe(752);
    expect(layout('review')).toEqual({top:534,pouch:717,base:38});
    expect(layout('volley').top).toBe(646);
    expect(layout('edit').top).toBe(376);
    expect(layout('idle',true).top).toBe(461);
    expect(layout('volley',true).top).toBe(535);
    expect(layout('review',true).top).toBe(535);
  });
  it('folds only on tap, arms after a downward pull and disarms on return',()=>{
    expect(pullState(1,2,false,false)).toEqual({moved:false,armed:false});
    expect(pullState(13,2,false,false)).toEqual({moved:true,armed:false});
    expect(pullState(0,12,false,false).armed).toBe(true);
    expect(pullState(0,8,true,true).armed).toBe(true);
    expect(pullState(0,6,true,true)).toEqual({moved:true,armed:false});
    expect(pullState(0,0,true,false)).toEqual({moved:true,armed:false});
  });
  for(const ball of [true,false])it('tracks the finger and lands the '+(ball?'ball':'plane')+' in 320ms',()=>{
    const start={x:195,y:567},end={x:243,y:762};
    const frame=(ms:number,reduced=false)=>foldFrame(ms,start,end,ball,reduced);
    expect(foldFrame(0,start,{x:195,y:716},ball,false)).toMatchObject({...start,ink:1,reveal:0});
    const mid=frame(160);
    expect(mid.y).toBeGreaterThan(start.y);
    expect(mid.y).toBeLessThan(end.y);
    expect(mid.x-foldFrame(160,start,{...end,x:195},ball,false).x).toBeCloseTo(48);
    expect(mid.crease).toBeGreaterThan(0);
    expect(frame(320)).toMatchObject({...end,ink:0,crease:1,reveal:1,width:ball?26:40});
    expect(frame(0,true)).toEqual(frame(320));
  });
});

describe('room projection',()=>{
  it('keeps the card grid still during dictation and changes of controls without an obstructing approval',()=>{
    const controls = {view:'idle',visibleEdge:852} as const;
    const idle = stageLayout(852,59,34,controls);
    const cases: [Partial<Parameters<typeof stageLayout>[3]>,number][] = [
      [{recording:true},668],
      [{recording:true,partial:true},607],
      [{view:'review'},534],
      [{view:'review',recording:true,partial:true},389],
      [{view:'volley'},646],
      [{drawerOpen:true},461],
      [{view:'volley',drawerOpen:true},535],
      [{approvalHeight:68},675],
      [{view:'volley',approvalHeight:58},579],
      [{view:'edit',visibleEdge:500},376],
    ];
    expect(idle.overlayTop).toBe(752);
    expect(59+75+idle.stationHeight).toBeLessThan(534);
    for(const [overrides,edge] of cases){
      const layout = stageLayout(852,59,34,{...controls,...overrides});
      expect(layout.overlayTop).toBe(edge);
      expect(layout.roomFloor).toBe(idle.roomFloor);
      expect(layout.roomScale).toBe(idle.roomScale);
      expect(layout.roomOffset).toBe(idle.roomOffset);
      expect(layout.stationTop).toBe(idle.stationTop);
      expect(layout.stationHeight).toBe(idle.stationHeight);
    }
  });

  it('keeps the last review row above a visible approval without moving the room',()=>{
    const review = {view:'review',visibleEdge:852} as const;
    const normal = stageLayout(852,59,34,review);
    const pending = stageLayout(852,59,34,{...review,approvalHeight:58});
    const approvalTop = pending.top - 9 - 58;
    expect(approvalTop).toBe(467);
    expect(pending.stationTop).toBe(59+75);
    expect(pending.overlayTop).toBe(approvalTop);
    expect(pending.stationTop+pending.stationHeight).toBeLessThanOrEqual(approvalTop);
    expect(pending.roomFloor).toBe(normal.roomFloor);
    expect(pending.roomScale).toBe(normal.roomScale);
    expect(pending.roomOffset).toBe(normal.roomOffset);
    expect(stageLayout(852,59,34,{...review,approvalHeight:0})).toEqual(normal);
  });

  it('bounds the grid even when a short screen cannot fit three full rows above the approval',()=>{
    for(const view of ['idle','review','volley'] as const){
      for(const approvalHeight of [58,72]){
        const layout = stageLayout(600,59,34,{view,visibleEdge:600,approvalHeight});
        expect(layout.stationHeight).toBeGreaterThan(0);
        expect(59+75+layout.stationHeight).toBeLessThanOrEqual(layout.top-9-approvalHeight);
      }
    }
  });

  it('keeps the lowest sofa and desk labels clear of the dock on short and tall screens at every size',()=>{
    for(const [height,top,bottom] of [[600,47,34],[667,20,0],[852,59,34],[932,59,34]] as const){
      const {roomFloor,roomScale,roomOffset,top:dockTop}=stageLayout(height,top,bottom,{view:'idle',visibleEdge:height});
      const roomY=(y:number)=>roomOffset+y*roomScale;
      expect(roomY(553)).toBeCloseTo(roomFloor);
      expect(roomFloor).toBeLessThanOrEqual(dockTop-145);
      for(const size of [0,1,2]){
        const scale=residentScale(roomScale,size);
        expect(roomY(356)+9*scale+8.5).toBeLessThan(dockTop);
        expect(roomY(490)+35*scale+8.5).toBeLessThanOrEqual(roomFloor);
      }
    }
  });
});

describe('toy drawer',()=>{
  it('centers the loaded prop after browsing away and updates highlighting even without a scroll event',()=>{
    const items=[5,3,2,7,6].map((kind,i)=>({
      dataset:{kind:String(kind)},offsetLeft:146+i*68,offsetWidth:68,pressed:false,
      setAttribute(name:string,value:string){if(name==='aria-pressed')this.pressed=value==='true'},
    }));
    const track={clientWidth:360,scrollLeft:0,querySelectorAll:()=>items};
    const sync=(kind?:number)=>syncToyTray(track as unknown as HTMLElement,kind);
    const highlighted=()=>items.filter(i=>i.pressed).map(i=>i.dataset.kind);
    expect(sync(2)).toBe(items[2]);
    expect(track.scrollLeft).toBe(136);
    track.scrollLeft=271;
    expect(sync()).toBe(items[4]);
    expect(highlighted()).toEqual(['6']);
    sync(2);
    expect(track.scrollLeft).toBe(136);
    expect(highlighted()).toEqual(['2']);
    track.scrollLeft=0;
    sync(5);
    expect(highlighted()).toEqual(['5']);
  });
});

describe('draft isolation',()=>{
  it('reserves one delivery through ACK, even for a subsequent identical edit',()=>{
    const buffer=draftBuffer();
    const first=buffer.launch('原稿',1);
    expect(()=>buffer.launch('新稿',2)).toThrow();
    expect(buffer.settle(first,true,2,false)).toBeUndefined();
    const next=buffer.launch('原稿',2);
    expect(buffer.settle(first,true,2,true)).toBeUndefined();
    expect(buffer.settle(next,false,2,true)).toBe('原稿');
  });
  it('recovers failures without overwriting a new dictation or a parked draft',()=>{
    const buffer=draftBuffer();
    buffer.park('玩具前的草稿');
    const ticket=buffer.launch('未送达',4);
    expect(buffer.settle(ticket,false,4,false)).toBeUndefined();
    expect(buffer.saved).toBe(true);
    expect(buffer.resume()).toBe('未送达');
    expect(buffer.resume()).toBe('玩具前的草稿');
    expect(buffer.saved).toBe(false);
  });
});
