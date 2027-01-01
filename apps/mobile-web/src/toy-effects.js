// One shared pool for trails, impact rings and debris, even at full volley.
const LIMIT=144;
const materials=[
 ['paper','#faf9f2','#9bcde8'], ['paper','#ffe8a6','#9bdefb'], ['star','#ffc3df','#abffe4'],
 ['drop','#ffbb24','#fffbea'], ['ice','#d7fbff','#95502d'], ['petal','#ff7094','#ffcbcd'],
 ['crumb','#fff7db','#f55570'], ['crumb','#ffca78','#c66b32'], ['fold','#fffce9','#78ebff'],
 ['star','#fff781','#ffb74e'], ['pearl','#503346','#d2adff']
];
export function toyEffects(fx,ellipse,star){
 const pool=[];
 let count=0,next=0;
 function add(shape,x,y,vx,vy,r,life,color){
  const i=count<LIMIT?count++:next++%LIMIT;
  const p=pool[i]??={};
  p.shape=shape;p.x=x;p.y=y;p.vx=vx;p.vy=vy;
  p.r=r;p.life=life;p.age=0;p.color=color
 }
 function trail(f,dt){
  f.tailX+=(f.x-f.tailX)*dt*25;
  f.tailY+=(f.y-f.tailY)*dt*25;
  if((f.sparkIn-=dt)>0)return;
  f.sparkIn=f.wild?.045:.073;
  const [shape,a,b]=materials[f.k];
  add(shape,f.x,f.y,Math.random()*65-32,-24,2.4,.23,Math.random()<.5?a:b)
 }
 function burst(f,x,y){
  const [shape,a,b]=materials[f.k],n=f.wild?10:6;
  add('ring',x,y,0,0,f.wild?38:25,.22,a);
  const phase=Math.random()*Math.PI;
  for(let i=0;i<n;i++){
   const angle=i*2*Math.PI/n+phase;
   const speed=(.55+Math.random()*.6)*(f.wild?218:143);
   const spark=i%4===0;
   add(spark?'star':shape,x,y,Math.cos(angle)*speed,Math.sin(angle)*speed-48,
    spark?4.7:2+Math.random()*2,.28+Math.random()*.2,spark?'#fff5b4':i%2?a:b)
  }
 }
 function step(dt){
  for(let i=count-1;i>=0;i--){
   const p=pool[i];
   p.age+=dt;
   if(p.age>=p.life){
    pool[i]=pool[--count];pool[count]=p;
   }else if(p.shape!=='ring'){
    p.x+=p.vx*dt;p.y+=p.vy*dt;p.vy+=380*dt
   }
  }
 }
 function paint(){
  fx.save();
  for(let i=0;i<count;i++){
   const {x,y,vx,age,life,r,shape,color}=pool[i];
   const t=age/life,s=r*(1-.5*t);
   fx.globalAlpha=1-t*t;
   if(shape==='ring'){
    fx.strokeStyle=color;fx.lineWidth=2.7*(1-t);
    fx.beginPath();fx.arc(x,y,r*(.15+.85*t),0,2*Math.PI);fx.stroke()
   }else if(shape==='star')star(fx,x,y,s,color);
   else if(shape==='pearl'||shape==='crumb'){
    ellipse(fx,x,y,s,s,color);
    if(shape==='pearl')ellipse(fx,x-s*.3,y-s*.4,s*.32,s*.32,'#fff6')
   }else{
    fx.save();fx.translate(x,y);fx.rotate(vx*.021+t*4);fx.fillStyle=color;
    if(shape==='paper')fx.fillRect(-s,-s*.55,2*s,s*1.1);
    else if(shape==='ice'){
     fx.fillRect(-s,-s,2*s,2*s);fx.fillStyle='#fffb';fx.fillRect(-s,-s,2*s,.55*s)
    }else if(shape==='fold'){
     fx.beginPath();fx.moveTo(-s,s);fx.lineTo(1.7*s,0);fx.lineTo(-s,-s);fx.fill()
    }else if(shape==='drop'){
     fx.beginPath();fx.moveTo(0,-1.7*s);fx.quadraticCurveTo(1.8*s,s,0,s);
     fx.quadraticCurveTo(-1.8*s,s,0,-1.7*s);fx.fill()
    }else ellipse(fx,0,0,s*.72,s*1.7,color);
    fx.restore()
   }
  }
  fx.restore()
 }
 function paintTrail(f){
  fx.save();fx.lineCap='round';fx.strokeStyle=materials[f.k][1];
  fx.beginPath();fx.moveTo(f.tailX,f.tailY);fx.lineTo(f.x,f.y);
  fx.lineWidth=10;fx.globalAlpha=.22;fx.stroke();
  fx.lineWidth=3;fx.globalAlpha=.82;fx.stroke();fx.restore()
 }
 return {step,trail,burst,paint,paintTrail,clear(){count=next=0},get active(){return count>0}}
}
