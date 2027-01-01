// One audio graph per deck. Keep the gesture path synchronous for WebKit.
export function deckAudio({enabled,recording,signal}){
 let ctx,master;
 const last=new Map();
 const available=()=>!signal.aborted&&enabled()&&!recording();
 function unlock(event){
  if(event?.target?.closest?.('#voice')||!available())return;
  const Audio=window.AudioContext||window.webkitAudioContext;
  if(!Audio)return;
  try{
   if(!ctx||ctx.state==='closed'){
    ctx=new Audio();last.clear();
    master=ctx.createGain();master.gain.value=.21;
    const compressor=ctx.createDynamicsCompressor();
    compressor.threshold.value=-8;compressor.knee.value=8;compressor.ratio.value=3;
    compressor.attack.value=.003;compressor.release.value=.12;
    master.connect(compressor).connect(ctx.destination)
   }
   if(ctx.state!=='running')void ctx.resume().catch(()=>{});
   // A valid touchend/click can succeed even if pointerdown was rejected.
   const silent=ctx.createBufferSource();
   silent.buffer=ctx.createBuffer(1,1,ctx.sampleRate);
   silent.connect(master);silent.start()
  }catch{ /* Audio unavailable. Retry on the next gesture. */ }
 }
 for(const name of ['pointerdown','touchend','click']){
  document.addEventListener(name,unlock,{capture:true,passive:true,signal})
 }
 document.addEventListener('visibilitychange',()=>{
  if(ctx&&!document.hidden)unlock()
 },{signal});
 signal.addEventListener('abort',()=>{
  if(ctx&&ctx.state!=='closed')void ctx.close().catch(()=>{})
 },{once:true});

 function play(kind,strength=1,variant=0){
  if(!ctx||!available()||document.hidden||ctx.state==='closed')return;
  const now=ctx.currentTime;
  // One snapshot can complete several tasks or request multiple approvals.
  if(now-(last.get(kind)??-1)<.035)return;
  last.set(kind,now);
  function tone(from,to,duration,level,delay=0,wave='sine'){
   const osc=ctx.createOscillator(),env=ctx.createGain(),t=now+delay;
   osc.type=wave;
   osc.frequency.setValueAtTime(from,t);
   osc.frequency.exponentialRampToValueAtTime(to,t+duration*.6);
   env.gain.setValueAtTime(0,t);
   env.gain.linearRampToValueAtTime(level*strength,t+.004);
   env.gain.exponentialRampToValueAtTime(.001,t+duration);
   osc.connect(env).connect(master);
   osc.start(t);osc.stop(t+duration+.005)
  }
  switch(kind){
   case 'pluck':{
    const hz=500+variant*48;
    tone(hz,hz*.92,.12,.96,0,'triangle');
    tone(hz*2.03,hz*2,.055,.27);break
   }
   case 'launch':
    tone(295,980,.18,.95,0,'triangle');tone(750,205,.07,.5);break;
   case 'bounce':
    if(variant===3){
     const shell=ctx.createBufferSource();
     shell.buffer=ctx.createBuffer(1,Math.floor(ctx.sampleRate*.08),ctx.sampleRate);
     const data=shell.buffer.getChannelData(0);
     for(let i=0;i<data.length;i++)data[i]=(Math.random()-.5)*.55*strength*Math.exp(-6*i/data.length);
     shell.connect(master);shell.start();
     tone(420,110,.14,.95);tone(800,220,.08,.42,.028)
    }else if(variant===9){
     tone(850,985,.14,.8);tone(1090,1310,.2,.55,.06)
    }else{
     tone([4,6,10].includes(variant)?340:570,variant===2?780:195,.12,1,0,'triangle');
     tone(910,360,.045,.36)
    }
    break;
   case 'tap':
    tone(540,1150,.14,.94);tone(1060,1560,.065,.22);break;
   case 'delivered':
    tone(523,523,.34,.8);tone(659,659,.32,.7,.035,'triangle');break;
   case 'rest':
    tone(520,440,.4,.72);tone(392,330,.41,.62,.06);break;
   case 'wait':
    tone(880,880,.25,.93);tone(660,660,.32,.92,.15);break
  }
 }
 return {audio:()=>ctx,play,unlock}
}
