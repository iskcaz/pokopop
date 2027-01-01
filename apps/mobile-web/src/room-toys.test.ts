import { describe, expect, it, vi } from 'vitest';
import { roomToys, trajectory } from './room-toys.js';
import { stageLayout } from './dock.js';

const dt=1/120, top=46, bottom=525, H=844;
const origin={x:195,y:741};
const resident={actor:{},x:195,feet:420,w:33,h:82};
type Sprite={k:number,x:number,y:number};

function rig() {
  const finite=(...args:unknown[])=>{
    if(args.some(v=>typeof v==='number'&&!Number.isFinite(v)))throw Error('Non-finite geometry');
  };
  const translate=vi.fn(finite);
  const ctx=new Proxy({}, {get:(_,key)=>key==='translate'?translate:finite});
  const metrics={rings:0,sparks:0,draws:0,quiet:false};
  const fx=new Proxy({}, {get:(_,key)=>(...args:unknown[])=>{
    finite(...args);
    if(key==='arc')metrics.rings++;
    if(key==='fill'||key==='fillRect'||key==='arc')metrics.draws++;
  }});
  const air:Sprite[]=[],stains:Sprite[]=[];
  const item=(c:unknown,k:number,x:number,y:number,size:number,angle:number)=>{
    finite(x,y,size,angle);
    (c===fx?air:stains).push({k,x,y});
  };
  const impact=vi.fn(),thump=vi.fn();
  const toys=roomToys({
    ctx,fx,item,impact,thump,ellipse:finite,glow:finite,splat:finite,
    star:(...args:unknown[])=>{finite(...args);metrics.sparks++},
    reduced:()=>metrics.quiet,
  });
  const paint=()=>{
    air.length=stains.length=metrics.rings=metrics.sparks=metrics.draws=0;
    toys.paintShot(bottom);
    toys.residue(top,bottom);
    return air;
  };
  const step=(frames=1,actors:typeof resident[]=[])=>{
    for(let i=0;i<frames;i++)toys.step(dt,top,bottom,actors,H);
    return paint();
  };
  return {toys,metrics,impact,thump,paint,step,stains,translate};
}

describe('room toy volleys',()=>{
  it('keeps a settled toy at the exact same canvas position across dock transitions',()=>{
    const {toys,metrics,translate}=rig();
    metrics.quiet=true;
    toys.launch(trajectory(2,25,.34),origin);
    const states = [
      {view:'volley'}, {view:'idle'}, {view:'idle',recording:true},
      {view:'idle',recording:true,partial:true}, {view:'review'}, {view:'review',drawerOpen:true},
      {view:'idle',approvalHeight:64},
    ] as const;
    for(const controls of states){
      const {roomFloor}=stageLayout(H,top,34,{...controls,visibleEdge:H});
      toys.step(dt,top,roomFloor,[],H);
      toys.residue(top,roomFloor);
    }
    expect(translate).toHaveBeenCalledTimes(states.length);
    for(const position of translate.mock.calls)expect(position).toEqual(translate.mock.calls[0]);
  });

  it('keeps new and already flying shots independent and evicts the oldest first',()=>{
    const {toys,step}=rig();
    toys.launch(trajectory(1,-45,.5),origin);
    const y=step(4)[0]!.y;
    toys.launch(trajectory(5,70,1),origin);
    const pair=step();
    expect(pair[0]!.y).toBeLessThan(y);
    expect(pair[1]!.y).toBeGreaterThan(pair[0]!.y);
    const kinds=Array.from({length:43},(_,i)=>i%11);
    for(const k of kinds)toys.launch(trajectory(k,0,.4),origin);
    expect(step().map(f=>f.k)).toEqual(kinds.slice(-16));
    toys.clear();
    expect(toys.active).toBe(false);
  });

  it('keeps the gentle landing in the room and clears debris and stains',()=>{
    const {toys,step,metrics,stains}=rig();
    const path=trajectory(8,32,.5);
    toys.launch(path,origin);
    expect(step(Math.ceil(path.duration/dt))).toHaveLength(0);
    expect(metrics.rings).toBe(1);
    expect(metrics.sparks).toBeGreaterThan(0);
    expect(stains).toHaveLength(1);
    step(60);
    expect(toys.active).toBe(false);
    step(12*120);
    expect(stains).toHaveLength(0);
  });

  it('rebounds at all four screen walls, including below the room and above the safe area',()=>{
    const {toys,step,thump}=rig();
    toys.launch(trajectory(2,100,1,true),{x:95,y:790});
    const xs:number[]=[],ys:number[]=[];
    for(let i=0;i<360;i++){
      const f=step()[0]!;
      xs.push(f.x);ys.push(f.y);
    }
    for(const [values,edge] of [[xs,390],[ys,H]] as const) {
      const min=Math.min(...values),max=Math.max(...values);
      expect(min).toBeGreaterThan(0);
      expect(min).toBeLessThan(24);
      expect(max).toBeGreaterThan(edge-24);
      expect(max).toBeLessThan(edge);
      for(const extreme of [min,max]){
        const i=values.indexOf(extreme);
        expect((values[i-1]!-extreme)*(values[i+1]!-extreme)).toBeGreaterThan(0);
      }
    }
    expect(thump.mock.calls.length).toBeGreaterThan(6);
    step(420);
    expect(toys.active).toBe(false);
  });

  it('exchanges opposing velocities on contact and produces sparks without touching a wall',()=>{
    const {toys,step,metrics,thump}=rig();
    toys.launch(trajectory(1,60,.4,true),{x:161,y:500});
    toys.launch(trajectory(9,-60,.4,true),{x:229,y:500});
    const before=step(3).map(f=>f.x);
    const after=step(4).map(f=>f.x);
    expect(after[0]).toBeLessThan(before[0]!);
    expect(after[1]).toBeGreaterThan(before[1]!);
    expect(metrics.rings).toBe(1);
    expect(metrics.sparks).toBeGreaterThan(0);
    expect(thump).toHaveBeenCalledOnce();
  });

  it('reacts once on contact with a resident, then bounces away and keeps flying',()=>{
    const {toys,step,impact,metrics}=rig();
    toys.launch(trajectory(3,0,.7,true),{x:195,y:440});
    const contact=step(1,[resident])[0]!.y;
    expect(impact).toHaveBeenCalledWith(resident.actor,3,false);
    expect(metrics.sparks).toBeGreaterThan(0);
    expect(step(8,[resident])[0]!.y).toBeGreaterThan(contact);
    expect(impact).toHaveBeenCalledOnce();
    step(720,[resident]);
    expect(toys.active).toBe(false);
  });

  it('prevents fast head-on shots crossing in one 60 Hz frame',()=>{
    const {toys,paint,metrics}=rig();
    toys.launch(trajectory(1,118,1,true),{x:180,y:600});
    toys.launch(trajectory(3,-118,1,true),{x:210,y:600});
    toys.step(1/60,top,bottom,[],H);
    const [left,right]=paint();
    expect(left!.x).toBeLessThan(180);
    expect(right!.x).toBeGreaterThan(210);
    expect(metrics.rings).toBe(1);
  });

  it('bounds effects, residues and lifetime across coincident spawns and screen changes',()=>{
    const {toys,paint,metrics,stains,step}=rig();
    for(let i=0;i<420;i++){
      for(let j=0;j<3;j++)toys.launch(trajectory((i+j)%11,i%2?118:-118,1,true),origin);
      const h=i%90<45?610:H;
      toys.step(dt,top,h-260,[resident],h);
      const air=paint();
      expect(air.length).toBeLessThanOrEqual(16);
      expect(air.every(f=>f.x>0&&f.x<390&&f.y>0&&f.y<h)).toBe(true);
      expect(metrics.draws+metrics.sparks).toBeLessThanOrEqual(144*2);
    }
    step(720);
    expect(toys.active).toBe(false);
    for(let i=0;i<40;i++)toys.launch(trajectory(5,0,.5),origin);
    step(300);
    expect(stains).toHaveLength(12);
  });

  it('keeps guide, animation and landing geometry finite for every prop and rejects invalid input',()=>{
    const {toys,step}=rig();
    for(const wild of [false,true]){
      for(let k=0;k<11;k++){
        const f=trajectory(k,k%2?-115:115,1,wild);
        toys.guide(f,top,bottom,H,origin);
        toys.launch(f,origin);
      }
      toys.launch(trajectory(NaN,Infinity,NaN,wild),{x:NaN,y:Infinity});
      toys.step(NaN,top,bottom,[],H);
      for(let i=0;i<700;i++)step();
      expect(toys.active).toBe(false);
      toys.clear();
    }
  });

  it('resolves hits immediately with reduced motion and drops trails on a live preference change',()=>{
    const {toys,impact,metrics,step}=rig();
    toys.launch(trajectory(4,-58,1,true),origin);
    step(8);
    metrics.quiet=true;
    toys.launch(trajectory(2,0,.34,true),origin);
    expect(step(1,[resident])).toHaveLength(0);
    expect(impact).toHaveBeenCalledWith(resident.actor,2,false);
    expect(metrics.rings+metrics.sparks+metrics.draws).toBe(0);
    expect(toys.active).toBe(false);
  });
});
