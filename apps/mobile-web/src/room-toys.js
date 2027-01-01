import { toyEffects } from './toy-effects.js';

const {sin,cos,PI}=Math;
const clamp=(v,lo,hi)=>Math.max(lo,Math.min(v,hi));
const bounce=new Map([[0,.51],[2,.62],[7,.44]]);
const spill=new Map([[4,'#713722bb'],[6,'#fff4e2'],[10,'#ac7eccdc']]);
const durations=[.61,.76,.56,.53,.53,1.32,.49,.56,1.08,.59,.52];
const CAPACITY=16,R=14,WIDTH=390,MAX_SPEED=2400;

export function trajectory(k,dx,depth,wild=false){
 if(!Number.isInteger(k)||k<0||k>=durations.length)k=0;
 dx=Number.isFinite(dx)?clamp(dx,-118,118):0;
 depth=Number.isFinite(depth)?clamp(depth,0,1):.5;
 const power=clamp((depth-.10)/.9,0,1);
 return {k,dx,depth,power,wild,tx:clamp(195+dx*1.62,27,363),duration:durations[k]*(.88+.29*power)}
}

function projectile(f,origin,bottom){
 const x0=Number.isFinite(origin?.x)?origin.x:195-f.dx;
 const y0=Number.isFinite(origin?.y)?origin.y:bottom+201+58*f.depth;
 return {...f,x0,y0,x:x0,y:y0,tailX:x0,tailY:y0,sparkIn:0,
  time:0,angle:0,stage:'air',ground:y0,vx:10*f.dx,vy:-980-f.power*635,
  canHit:0,until:2.9+f.power*1.25}
}

// Keep floor depth separate from height. A long throw can cross the front
// row overhead even when the projected paths intersect.
function sample(f,t,top,bottom){
 const {k,dx,power,tx}=f;
 const target=bottom-30-(bottom-top-117)*power;
 const sofa=top+(bottom-top)*.37;
 const ty=k===8||k===5||k===1?Math.max(target,tx<215?sofa:top+(bottom-top)*.49):target;
 const u=1-t,lift=(k===6?71:k===8?138:k===5?118:98)+power*64;
 let x=f.x0*u+tx*t,ground=f.y0*u+ty*t;
 let angle=t*PI*(dx<0?-1:1)*(k===1?3.7:k===3?1.3:2);
 if(k===8||k===5){
  const wing=k===8,bank=sin(PI*t*(wing?2:5));
  x+=bank*sin(PI*t)*(wing?48:24);
  ground-=sin(PI*t)*(wing?32:20);
  angle=wing?.72*bank+.5*t:.54*bank
 }
 f.x=clamp(x,23,367);f.y=Math.max(top+60,ground-4*lift*t*u);
 f.ground=ground;f.angle=angle
}

function walls(f,H){
 let hit=false;
 if(f.x<R||f.x>WIDTH-R){
  f.x=clamp(f.x,R,WIDTH-R);
  if((f.x===R?f.vx:-f.vx)<0){f.vx*=-.955;hit=true}
 }
 if(f.y<R||f.y>H-R){
  f.y=clamp(f.y,R,H-R);
  if((f.y===R?f.vy:-f.vy)<0){f.vy*=-.955;hit=true}
 }
 return hit
}
function fly(f,dt,H){
 f.vy+=410*dt;
 // A volley can concentrate several toys' kinetic energy in one toy.
 const speed2=f.vx*f.vx+f.vy*f.vy;
 if(speed2>MAX_SPEED*MAX_SPEED){
  const scale=MAX_SPEED/Math.sqrt(speed2);
  f.vx*=scale;f.vy*=scale
 }
 f.x+=f.vx*dt;f.y+=f.vy*dt;
 f.angle+=dt*(f.vx*.008+5);
 return walls(f,H)
}

// Equal masses exchange velocity along the contact normal. Separate even
// coincident spawns, but never add an impulse to a pair already parting.
function collide(a,b){
 const dx=b.x-a.x,dy=b.y-a.y,d2=dx*dx+dy*dy;
 if(d2>=4*R*R)return false;
 const d=Math.sqrt(d2),nx=d?dx/d:1,ny=d?dy/d:0;
 const overlap=R-d/2;
 a.x-=nx*overlap;a.y-=ny*overlap;b.x+=nx*overlap;b.y+=ny*overlap;
 const approach=(a.vx-b.vx)*nx+(a.vy-b.vy)*ny;
 if(approach<=0)return false;
 const impulse=.975*approach;
 a.vx-=impulse*nx;a.vy-=impulse*ny;
 b.vx+=impulse*nx;b.vy+=impulse*ny;
 return approach>55
}

export function roomToys({ctx,fx,ellipse,glow,star,item,splat,impact,thump,reduced=()=>false}){
 const stains=[],shots=[],effects=toyEffects(fx,ellipse,star);
 let feedbackDelay=0;
 function guide(path,top,bottom,H=bottom+291,origin){
  const f=projectile(path,origin,bottom);
  const wild=f.wild&&!reduced();
  fx.save();
  fx.beginPath();fx.rect(0,wild?0:top+54,390,wild?bottom:bottom-top-54);fx.clip();
  fx.lineWidth=1.9;fx.strokeStyle='#fffbe6';fx.shadowColor='#985837';fx.shadowBlur=4;
  fx.setLineDash([3,7]);fx.beginPath();fx.moveTo(f.x,f.y);
  for(let i=1;i<=48;i++){
   // Show the first bank in full-screen mode. Actors and other projectiles
   // remain live, so a long-range prediction would be misleading.
   if(wild){for(let j=0;j<4;j++)fly(f,1/240,H)}
   else sample(f,i/48,top,bottom);
   fx.lineTo(f.x,f.y)
  }
  fx.stroke();fx.setLineDash([]);
  if(!wild){
   glow(fx,f.x,f.y,23,'#ffed9cc9');
   fx.beginPath();fx.ellipse(f.x,f.y,14,8,0,0,PI*2);fx.stroke()
  }
  fx.restore()
 }
 function launch(path,origin){
  if(shots.length===CAPACITY)shots.shift();
  shots.push(projectile(path,origin,553))
 }
 function settle(f,top,bottom){
  if(stains.length===12)stains.shift();
  stains.push({k:f.k,x:f.x,v:(f.y-top)/(bottom-top),age:0,angle:f.angle,wall:f.y<top+.38*(bottom-top)})
 }
 function contact(f,strength,x=f.x,y=f.y){
  effects.burst(f,x,y);
  if(feedbackDelay<=0){
   thump(f.k,strength);feedbackDelay=.065
  }
 }
 function caught(f,actors){
  for(const a of actors){
   if(Math.abs(a.x-f.x)>a.w)continue;
   const depth=f.ground-a.feet;
   if(depth>12||depth< -a.h-7||(depth< -15&&f.ground-f.y>10))continue;
   if(f.y<a.feet-a.h-7||f.y>a.feet+10)continue;
   impact(a.actor,f.k,f.stage!=='air'&&f.z>-10);
   return true
  }
  return false
 }
 function gentle(f,dt,top,bottom,actors){
  const airborne=f.stage==='air';
  if(airborne)sample(f,Math.min(1,f.time/f.duration),top,bottom);
  else{
   f.x+=f.vx*dt;
   if(f.x<27||f.x>363){f.vx*=-.62;f.x=clamp(f.x,27,363);contact(f,.35)}
   f.vx*=Math.exp(-dt*(f.k===1?4.8:2.55));
   f.ground=clamp(top+f.v*(bottom-top),top+85,bottom-28);
   if(f.stage!=='roll'){
    f.vy+=930*dt;f.z+=f.vy*dt;
    if(f.z>=0){
     f.z=0;
     contact(f,1/(f.count+2),f.x,f.ground);
     f.vy*=-(bounce.get(f.k)??0);
     if(!bounce.has(f.k))f.stage='roll';
     else if(f.stage==='fall')f.stage='bounce';
     else if(++f.count===(f.k===2?3:2))f.stage='roll'
    }
   }
   f.y=f.ground+f.z;
   f.angle+=f.vx*dt/(f.k===1?70:12)
  }
  if(caught(f,actors)){effects.burst(f,f.x,f.y);return false}
  if(airborne&&f.time>=f.duration){
   contact(f,1);
   if(!bounce.has(f.k)&&f.k!==1){settle(f,top,bottom);return false}
   const v=(f.y-top)/(bottom-top),surface=f.x<215?.37:.49,fall=v<surface;
   Object.assign(f,{stage:fall?'fall':f.k===1?'roll':'bounce',v:Math.max(surface,v),
    vx:Math.sign(f.dx||1)*(55+Math.abs(f.dx)*.92),vy:fall?0:-(175+f.power*65)*(f.k===7?.76:1),
    z:fall?(v-surface)*(bottom-top):0,count:0});
  }else if(f.stage==='roll'&&Math.abs(f.vx)<5){settle(f,top,bottom);return false}
  return true
 }
 function ricochet(f,dt,top,bottom,actors,H){
  if(fly(f,dt,H))contact(f,.55);
  // A brief grace period lets a toy clear the group after a hit. It can
  // strike another resident on the return trip, without getting trapped.
  if(f.time>=f.canHit&&f.time<4.2)for(const a of actors){
   const dx=f.x-a.x,dy=f.y-(a.feet-a.h/2);
   const px=a.w+7-Math.abs(dx),py=a.h/2+R-Math.abs(dy);
   if(px<=0||py<=0)continue;
   if(px<py){f.x+=Math.sign(dx||1)*px;f.vx=Math.sign(dx||1)*Math.abs(f.vx)}
   else{f.y+=Math.sign(dy||1)*py;f.vy=Math.sign(dy||1)*Math.abs(f.vy)}
   impact(a.actor,f.k,false);effects.burst(f,f.x,f.y);
   f.canHit=f.time+.22;f.until=Math.max(f.until,f.time+.86);
   break
  }
  if(f.time>=f.until){
   // Scatter where the toy is, never leave a stain over the controls.
   if(f.y>top+75&&f.y<bottom-24)settle(f,top,bottom);
   else if(f.time<f.until+.55)return true;
   contact(f,.65);return false
  }
  return true
 }
 function resolveQuietly(top,bottom,actors){
  effects.clear();
  for(const f of shots){
   // Resolve the aimed path immediately, retaining useful hit feedback.
   if(!f.time){
    let hit=false;
    for(let i=1;i<=48;i++){
     sample(f,i/48,top,bottom);
     if(caught(f,actors)){hit=true;break}
    }
    if(hit)continue;
    thump(f.k,.6)
   }
   if(!f.time||!f.wild||f.y>top+75&&f.y<bottom-24)settle(f,top,bottom);
  }
  shots.length=0
 }
 function advance(dt,top,bottom,actors,H){
  let kept=0;
  for(const f of shots){
   f.time+=dt;
   const active=f.wild?ricochet(f,dt,top,bottom,actors,H):gentle(f,dt,top,bottom,actors);
   if(!active)continue;
   if(f.wild){
    for(let i=0;i<kept;i++){
     const other=shots[i];
     if(other.wild&&collide(other,f))contact(f,.72,(other.x+f.x)/2,(other.y+f.y)/2)
    }
   }
   shots[kept++]=f
  }
  shots.length=kept;
  // Pair separation can push a neighbour through the wall.
  for(const f of shots)if(f.wild&&walls(f,H))contact(f,.55)
 }
 function step(dt,top,bottom,actors,H=bottom+291){
  if(!Number.isFinite(dt)||dt<=0||!Number.isFinite(bottom-top)||bottom<=top||!Number.isFinite(H)||H<2*R)return;
  dt=Math.min(1/60,dt);
  feedbackDelay-=dt;
  for(const s of stains)s.age+=dt;
  while(stains.length&&stains[0].age>=12)stains.shift();
  if(!shots.length&&!effects.active)return;
  if(reduced()){resolveQuietly(top,bottom,actors??[]);return}
  effects.step(dt);
  if(!shots.length)return;
  // At most 10 px per body per substep, so head-on shots cannot cross
  // a full contact diameter before we test the pair.
  const steps=shots.some(f=>f.wild)?Math.ceil(dt*240):1;
  for(let i=0;i<steps;i++)advance(dt/steps,top,bottom,actors??[],H);
  for(const f of shots)if(f.stage!=='roll')effects.trail(f,dt)
 }
 function paintShot(bottom){
  if(reduced())return;
  effects.paint();
  for(const f of shots){
   if(f.stage!=='roll')effects.paintTrail(f);
   if(!f.wild&&f.ground<=f.y+145&&f.ground<bottom-12){
    const h=Math.max(0,f.ground-f.y);
    ellipse(fx,f.x,f.ground+7,11+h*.035,4,'rgba(80,40,14,'+(.24/(1+h*.025))+')')
   }
   item(fx,f.k,f.x,f.y,26+11*Math.max(0,1-f.time/f.duration),f.angle)
  }
 }
 function residue(top,bottom){
  if(!stains.length)return;
  const quiet=reduced();
  ctx.save();ctx.beginPath();ctx.rect(0,top+54,390,bottom-top-54);ctx.clip();
  for(const {k,x,v,age,angle,wall} of stains){
   const t=quiet?1:Math.min(1,age*3), y=clamp(top+v*(bottom-top),top+81,bottom-27);
   ctx.save();ctx.translate(x,y);
   ctx.globalAlpha=quiet?1:Math.min(1,(12-age)/2);
   if(k===3){
    if(wall){
     const drip=quiet?1:1-Math.exp(-age*1.1);
     for(const [u,len] of [[-8,16],[6,22],[10,11]]){
      ellipse(ctx,u,len*drip*.5,1.6,len*drip*.5,'#fffef1bf');
      ellipse(ctx,u,len*drip,2,2.7,'#fffdf0c9')
     }
    }
    splat(0,wall?4*(quiet?1:1-Math.exp(-age)):0,1.15+.25*sin(t*PI))
   }else if(spill.has(k)){
    const color=spill.get(k);
    ellipse(ctx,0,3,16+4*t,8,color);
    ellipse(ctx,-7,-2,10,6,color);
    if(k===6){
     ctx.save();ctx.scale(1.28,.46+.32*(1-t));item(ctx,k,0,-5,29);ctx.restore()
    }
    for(let j=0;j<10;j++){
     const u=cos(j*2.4)*(9+13*t),w=sin(j*2.4)*12*t-11*sin(PI*t);
     if(k===4&&j%2){ctx.fillStyle='#daeff5cf';ctx.fillRect(u-2,w-2,5,5)}
     else ellipse(ctx,u,w,2.4,2.6,j%2===0?color:k===6?'#e35168':'#4d3041')
    }
   }else{
    if(k===9){
     glow(ctx,0,0,26,'#ffdd7beb');
     for(let j=0;j<6;j++)star(ctx,cos(j*PI/3)*18,sin(j*PI/3)*18,2+3*(1-t)+(quiet?0:sin(age*4+j)),'#fffacc')
    }
    ellipse(ctx,0,8,13,4,'#5b331d38');
    item(ctx,k,0,0,26,angle)
   }
   ctx.restore()
  }
  ctx.restore()
 }
 function clear(){
  shots.length=stains.length=feedbackDelay=0;
  effects.clear()
 }
 return {guide,launch,step,paintShot,residue,clear,get active(){return shots.length>0||effects.active}}
}
