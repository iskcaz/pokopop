import { deckAudio } from './deck-audio.js';
import {
 profile, brandBadge, seats, aliasStore, successor, messageTargets, partitionAgents, pickPendingApproval, resolveDropZone,
 deskState, takeSeat, leaveDesk, sentToDesk, resolveAgentStatus, settleAgent, deskDozing, restTask, trustedDeviceDisplayName
} from './pokedeck-state.js';
import { bindSleepDrag } from './sleep-drag.js';
import { bindDictation } from './dictation.js';
import { VoiceFeedback, drawVoice } from './voice-feedback.js';
import { availableVoiceEngines, getNativeVoicePlugin } from './voice-engine.js';
import { roomToys, trajectory } from './room-toys.js';
import { createSafeAreaReader, watchSafeArea } from './safe-area.js';
import { stageLayout, residentScale, syncToyTray, foldFrame, drawFold, pullState, draftBuffer } from './dock.js';
import { residentTaps, shouldLift, drawSummaries, demoSummary } from './summary.js';

export function mountDeck(start,hasArt,exit,copyPairing){


const live=!!start;
const listener=new AbortController();
const $=id=>document.getElementById(id),home=$('home'),draft=$('draft');
const ctx=$('world').getContext('2d'),fx=$('fx').getContext('2d');
for(const c of [ctx,fx]){c.scale(2,2);c.imageSmoothingQuality='high'}
const clamp=(x,a,b)=>Math.min(b,Math.max(a,x)),lerp=(a,b,t)=>a+(b-a)*t;
const {sin,cos,PI}=Math, tau=PI*2;
const readSafeArea=createSafeAreaReader();
let baseHeight=innerHeight,H=844,safeTop=0;
let layout=stageLayout(H,0,0,{view:'idle',visibleEdge:H});
let view='idle',drawerOpen=false,drawerTab=0,fold=null;
const drafts=draftBuffer();
let recordingFrom=null,voiceBase='',editUntil=0;
const recording=()=>recordingFrom!==null;
const inKeyboard=()=>view==='edit'||performance.now()<editUntil;
const roomY=y=>layout.roomOffset+y*layout.roomScale;
const unproject=y=>(y-layout.roomOffset)/layout.roomScale;
function layoutStage(w,h,scale){
 const phone=w<=540;
 const height=phone?Math.max(600,Math.round(h/scale)):844;
 const css=getComputedStyle(home);
 // Read resolved layout padding so iOS env(safe-area-inset-*) never yields NaN from raw custom properties.
 const {top:rawTop,bottom:rawBottom}=readSafeArea(css.paddingTop,css.paddingBottom,
  window.__POKEDECK_SAFE_AREA__,window.Capacitor,w<=h);
 const top=phone?Math.ceil(rawTop/scale):0;
 const bottom=phone?Math.ceil(rawBottom/scale):0;

 home.style.transform='scale('+scale+')';
 home.style.left=phone?'0px':(w-390*scale)/2+'px';
 home.style.top=phone?'0px':(h-844*scale)/2+'px';
 const vv=window.visualViewport;
 const edge=vv?(vv.offsetTop+vv.height-parseFloat(home.style.top))/scale:height;
 const next=stageLayout(height,top,bottom,{
  view,visibleEdge:edge,drawerOpen,recording:recording(),partial:voiceBase!==draft.value,
  approvalHeight:$('approval').offsetHeight
 });
 const delta=next.pouch-layout.pouch,scaleChanged=next.roomScale!==layout.roomScale;
 layout=next;H=height;safeTop=top;
 home.style.height=H+'px';
 home.style.setProperty('--base',layout.base+'px');
 home.style.setProperty('--top',top+'px');
 home.style.setProperty('--bottom',bottom+'px');
 home.style.setProperty('--dock-top',layout.top+'px');
 $('note').style.top=view==='edit'?Math.max(top+8,layout.top)+'px':'';
 if(scaleChanged)arrange();
 for(const c of [ctx,fx]){
  if(c.canvas.height===2*H)continue;
  c.canvas.height=2*H;c.setTransform(2,0,0,2,0,0);c.imageSmoothingQuality='high'
 }
 rubber.y+=delta;
 if(aim){aim.from.y+=delta;aim.p.y+=delta}
 if(minimal)sizeCards();
 for(const flight of flights)[flight.tx,flight.ty]=center(flight.a)
}
function resize(){
 if(document.hidden)return;
 const vv=window.visualViewport,editing=document.activeElement===draft;
 const keyboard=document.activeElement?.id==='binding'&&vv&&innerHeight-vv.height>120;
 const ratio=home.getBoundingClientRect().width/390||1;
 const renaming=document.activeElement?.id==='rename'&&vv&&innerHeight-vv.height>100;
 $('veil').style.bottom=renaming?Math.max(0,(innerHeight-vv.height-vv.offsetTop)/ratio)+'px':'';
 if(renaming)document.activeElement.scrollIntoView({block:'nearest'});
 $('drawer').style.maxHeight=keyboard?Math.max(210,(vv.height-28)/ratio)+'px':'';
 $('shade').style.bottom=keyboard?Math.max(0,(innerHeight-vv.height-vv.offsetTop)/ratio)+'px':'';
 const w=innerWidth,h=editing?Math.max(innerHeight,baseHeight):innerHeight;
 const scale=w<=540?w/390:Math.min(w/390,(h-32)/844);
 // Exiting the keyboard must reveal the approval before measuring its height.
 home.classList.toggle('edit',editing);
 layoutStage(w,h,scale);
 if(!editing)baseHeight=h;
}
for(const t of [window,window.visualViewport].filter(Boolean)) t.addEventListener('resize',resize,{signal:listener.signal});
window.visualViewport?.addEventListener('scroll',resize,{signal:listener.signal});
draft.onfocus=()=>{fold=null;syncNote()};
draft.onblur=()=>{
 composing=false;
 editUntil=performance.now()+160;
 syncNote()
};


// A slow or broken sprite must never stop the canvas loop. Each image
// joins the scene independently, including residents added by later snapshots.
const appeared=new WeakMap();
function asset(file){
 const img=new Image();
 if(hasArt){
  img.decoding='async';
  img.src=__DECK_ART_DIR__+'/'+file
 }
 return img
}
function opacity(img){
 if(!img?.complete||!img.naturalWidth)return 0;
 if(reducedMotion?.matches)return 1;
 if(!appeared.has(img))appeared.set(img,clock);
 return Math.min(1,.08+(clock-appeared.get(img))*5)
}
const desk=asset('bare.webp'),surprise=asset('surprise.webp'),goods=asset('goods.webp');
const slots=[[80,209],[162,206],[325,251],[49,322],[235,322],[338,356],[141,322],[243,207]];
const profiles=[
 ['gemini','Gemini','Antigravity','界面联调','喵！留一只耳朵给我！'],
 ['chatgpt','ChatGPT','Codex','代码检查','龙也会晕高的…'],
 ['claude','Claude','Claude Code','阅读笔记','等一下，我夹个书签！'],
 ['deepseek','DeepSeek','DeepSeek','资料整理','鲸鱼起飞了，咕噜…'],
 ['doubao','豆包','豆包','随手记','围巾要飞啦！'],
 ['workbuddy','WorkBuddy','WorkBuddy','今日待办','耳机还连着呢！'],
 ['grok','Grok','Grok','灵感速记','小心我的王冠！'],
 ['kimi','Kimi','Kimi','长文阅读','月亮也跟我一起飞啦。'],
 ['qwen','Qwen','通义千问','翻译校对','扇子借我挡挡风！'],
 ['glm','GLM','智谱','推理笔记','尾巴也要一起带上。'],
 ['cursor','Cursor','Cursor','编辑器','光标在这边！'],
 ['terminal','终端','Terminal','本地终端','等一下，命令还没写完。']
];
const props=['纸团','文件','糖果','鸡蛋','冰美式','小红花','莓果蛋糕','鲷鱼烧','纸飞机','灵感灯','芋泥波波','星星枕'];
const PILLOW=11;
const scenes=[['暖阳客厅','sun','moon'],['樱花书房','sakura','sakura-night'],['星海花房','glass','glass-night']];
const sessions=[
 ['PokoPop 界面联调','协议加密测试','首页交互评审'],
 ['架构方案评估','重构状态机讨论','周报提纲'],
 ['审查合并请求','桌面端权限梳理','文档校对'],
 ['接口日志排查','资料初筛','查询性能优化'],
 ['灵感收件箱','旅行清单','语音备忘'],
 ['今日待办','跨端会话整理'],
 ['热点简报','产品命名讨论'],
 ['长文精读','会议纪要'],
 ['中英摘要校对','检索策略'],
 ['指标对比','推理评测'],
 ['PokoPop · mobile-web','PokoPop · 动效'],
 ['~/pokopop — zsh','~/workspace — ssh','~/notes — zsh']
];
const key='vpad.pokedeck.v3';
let saved={};
try{saved=JSON.parse(localStorage.getItem(key))||{}}catch{/* storage unavailable or malformed JSON */}
const valid=(v,n)=>Number.isInteger(v)&&v>=0&&v<n;
const pad=valid(saved.pad,3)?saved.pad:0;
let decor=valid(saved.decor,3)?saved.decor:0;
let minimal=hasArt?saved.minimal===true:true,ball=saved.ball===true,dark=saved.dark===true,sound=saved.sound!==false,haptics=saved.haptics!==false;
let wild=saved.toyBounce==='wild';
const nativeVoice=getNativeVoicePlugin();
const androidApp=window.Capacitor?.getPlatform?.()==='android';
const voiceStyles=['auto','native','island'];
let voiceStyle=voiceStyles.includes(saved.voiceStyle)?saved.voiceStyle:'auto';
const summaryAgents=new Set(Array.isArray(saved.summaryAgents)?saved.summaryAgents.filter(s=>typeof s==='string'):[]);
let voiceEngine=['system','ios_local','mac_local'].includes(saved.voiceEngine)?saved.voiceEngine:'system';
if(voiceEngine==='ios_local'&&(!nativeVoice||androidApp))voiceEngine='system';
let localVariant=saved.localVariant==='turbo'?'turbo':'small';
let voiceAutoSend=saved.voiceAutoSend===true;
let macAsrReady=false,macAsrEngine='',transcribing=false;
let transportMode='',hostCaps={},managedDevices=null,devicesOpen=false,devicesBusy=false,canManageDevices=null;
let localModel={state:'idle',variant:localVariant,progress:0,downloadedVariants:[],activeVariant:localVariant,...(androidApp?{supported:false}:{})};
let localModelSub=null,audioLevelSub=null;
const voiceFx=new VoiceFeedback();
const reducedMotion=window.matchMedia?.('(prefers-reduced-motion: reduce)');
const transcriptLabel=()=>voiceEngine==='mac_local'?'电脑转写中':voiceEngine==='system'?'系统听写中':'离线转写中';
let size=valid(saved.size,3)?saved.size:1;
const sleeping=new Set(Array.isArray(saved.sleeping)?saved.sleeping.filter(s=>typeof s==='string'):[]);
const bindings=props.map((_,i)=>i===PILLOW?'':typeof saved.bindings?.[i]==='string'?saved.bindings[i].trim().slice(0,40):i===4?'继续推进，检查边界条件':'');
const chat=new Set([0,1,2,3,4,6,7,8,9]);
let people=[],team=[],selected,clock=0,prop=-1;
const flights=[];
let hold=null,aim=null,pouchHold=null,speech=null,roamAt=3,composing=false,serial=12;
let slot=0,editKind=null,tab=0,loadedAt=0;
const rubber={x:195,y:layout.pouch,vx:0,vy:0};
const dozing=a=>deskDozing(a,clock,aim?.a===a||flights.some(f=>f.a===a)||hold?.a===a);
const locked=()=>!!(aim||hold||recording()||dictating.held());
// Reserve the live send slot from release through ACK, including the time
// before hit() calls deliver(). Local toy flights never take the slot.
const busy=()=>sending||flights.some(f=>f.task);
function save(){
 try{localStorage.setItem(key,JSON.stringify({sleeping:[...sleeping],decor,pad,tray,trayVersion:2,summaryAgents:[...summaryAgents],voiceStyle,toyBounce:wild?'wild':'gentle',bindings,minimal,ball,dark,sound,haptics,voiceEngine,localVariant,voiceAutoSend,size}))}catch{/* private browsing or storage quota */}
}
function say(a,msg,time=1.75){
 if(!a||minimal)return;
 if(summaryAgents.has(a.brand)){a.summaryPulse=clock;return}
 speech={a,msg,start:clock,until:clock+time}
}
function node(parent,tag,cls='',label=''){
 const el=document.createElement(tag);el.className=cls;el.textContent=label;parent.append(el);return el
}
function symbol(type='send'){
 const el=document.createElementNS('http://www.w3.org/2000/svg','svg');
 for(const [k,v] of Object.entries({width:20,height:20,viewBox:'0 0 24 24','aria-hidden':'true'}))el.setAttribute(k,v);
 const path=document.createElementNS(el.namespaceURI,'path');
 path.setAttribute('d',({moon:'M10 2a10 10 0 1 0 12 12A9 9 0 0 1 10 2Z',send:'M2 11 22 2l-6 20-5-7 6-8-8 6Z',check:'M4 12l5 5 11-11'})[type]);
 if(type==='send'||type==='moon'){path.setAttribute('fill','currentColor');path.setAttribute('stroke','none')}
 el.append(path);return el
}
function applyStyle(){
 const [,day,night]=scenes[decor];
 if(hasArt)for(const [id,name] of [['day',day],['night',night]]){
  const src=__DECK_ART_DIR__+'/'+name+'.webp';
  const image=$(id);
  if(image.getAttribute('src')!==src){
   image.classList.remove('loaded');
   image.onload=image.onerror=()=>image.classList.add('loaded');
   image.src=src;
   if(image.complete&&image.naturalWidth)image.classList.add('loaded')
  }
 }
 home.classList.toggle('min',minimal);home.classList.toggle('dark',dark);
 $('stations').hidden=!minimal;
 if(minimal)toys.clear();
 const themeColor=minimal?(dark?'#131a24':'#faf9f6'):(dark?'#4e405e':'#f7d299');
 document.querySelector('meta[name="theme-color"]')?.setAttribute('content',themeColor);
 const statusBar=window.Capacitor?.isNativePlatform?.()?window.Capacitor.Plugins?.StatusBar:null;
 if(statusBar?.setStyle)void statusBar.setStyle({style:dark?'DARK':'LIGHT'}).catch(()=>{});
 resize();cards();fillTray()
}
const online=()=>order.map(i=>residents[i]);
const aliases=aliasStore({getItem:k=>localStorage.getItem(k),setItem:(k,v)=>localStorage.setItem(k,v)});
const currentTask=a=>a?.tasks.find(t=>t.taskId===a.id);
const display=t=>aliases.get(t.agentBrand,t.taskId)||t.title;
const title=a=>currentTask(a)?display(currentTask(a)):'选择会话';
const submitFor=t=>t&&(overrides.get(t.agentBrand+'::'+t.taskId)??t.autoSubmitDefault);
const overrides=new Map();
let sending=false,connected=!live,showOffline=false,host='',code='',link,noticeTimer,offlineTimer,revision=0,epoch=0;
let initial=true,queued,disposed=false,frame;
function notice(text){
 const el=$('notice');el.textContent=text;el.hidden=false;
 clearTimeout(noticeTimer);noticeTimer=setTimeout(()=>el.hidden=true,4200)
}
function syncOfflineBanner(){
 const demo=!live;
 $('offline').hidden=!demo&&(!live||connected||!showOffline);
 $('offline').textContent=demo?'离线演示':host?'电脑离线':'等待电脑连接';
 $('empty').hidden=!!people.length||(live&&!connected&&!showOffline);
}
function device(){
 clearTimeout(offlineTimer);
 if(!live||connected){
  showOffline=false;
 }else if(!showOffline){
  offlineTimer=setTimeout(()=>{showOffline=true;syncOfflineBanner()},1800);
 }
 syncOfflineBanner();
 $('empty').textContent=live?(connected?(minimal?'暂无在线 Agent':'客厅暂时没人'):'连接与设备'):'＋ 本机 Agent';
 if($('deviceHost'))$('deviceHost').textContent=(host||'电脑')+' · '+(connected?'在线':'离线');
 if($('deviceCode'))$('deviceCode').textContent=code||'—';
 if(!$('shade').hidden&&tab===2)render(2,true);
 syncNote()
}
function mockTask(a,title,taskId){
 return {agentBrand:a.brand,title,taskId,activitySummary:demoSummary(a.art),status:'idle',autoSubmitDefault:a.art!==11}
}
function saveDemo(){
 const extra=residents.map(a=>a.tasks.length-sessions[a.i].length);
 try{localStorage.setItem('vpad.pokedeck.demo.v1',JSON.stringify(extra))}catch{/* storage unavailable in demo mode */}
}
function letter(name){
 const img=new Image(),c=document.createElement('canvas');c.width=c.height=96;
 const g=c.getContext('2d'),badge=brandBadge(name);
 g.fillStyle=badge.color;g.beginPath();g.roundRect(3,3,90,90,22);g.fill();
 g.fillStyle='#fffdf8';g.textAlign='center';g.textBaseline='middle';
 const size=badge.label.length>2?27:badge.label.length>1?31:43;
 g.font='700 '+size+'px system-ui,sans-serif';g.fillText(badge.label,48,49);
 img.className='brand-mark';img.alt=badge.label;img.src=c.toDataURL();return img
}
function resident(i,art,brand,label,generic=false){
 const [look,,,,line]=profiles[art];
 const mark=letter(brand);
 const face=hasArt&&!generic?asset(look+'-face.webp'):mark;
 return {key:live?brand:look,look,art,face,i,name:label,brand,line,mark,chat:chat.has(art),tasks:[],turnOfPhrase:0,
  x:0,y:0,tx:0,ty:0,vx:0,vy:0,place:0,desk:0,steps:0,turn:false,walk:false,angle:0,spin:0,land:-5,
  hit:-5,pose:0,treats:new Map(),recent:12-i,...deskState(),get sleeping(){return sleeping.has(brand)}}
}
function mockResidents(){
 let extra=[];
 try{extra=JSON.parse(localStorage.getItem('vpad.pokedeck.demo.v1'))||[]}catch{/* ignore missing demo storage */}
 return profiles.map(([key,name],i)=>{
  const a=resident(i,i,name,name);
  a.tasks=sessions[i].map((s,j)=>mockTask(a,s,'demo:'+key+':'+j));
  for(let j=1;j<=Math.min(500,extra[i]||0);j++)a.tasks.push(mockTask(a,'新会话 '+j,'demo:'+key+':new:'+j));
  a.id=a.tasks[0].taskId;if(i<2){resolveAgentStatus(a,'work',0);a.until=i===0?12:30}
  return a
 })
}
function report(a,actual,real=true){
 const {completed,enteredWait}=resolveAgentStatus(a,actual,clock,real);
 if(completed&&!a.sleeping){
  say(a,'收尾啦，击个掌！');flash(a,'✓ 完工');haptic('delivered');play('delivered')
 }
 if(enteredWait&&(!a.sleeping||a.tasks.some(t=>t.status==='waiting'&&t.pendingApproval))){
  if(!a.sleeping)say(a,'到你拍板啦！');
  haptic('wait');play('wait')
 }
}
function showStatus(a){
 const actual=a.tasks.some(t=>t.status==='waiting')?'wait':a.tasks.some(t=>t.status==='busy')?'work':'idle';
 report(a,actual,a.tasks.some(t=>t.statusSource&&t.statusSource!=='unknown'))
}
function reconcile(a){
 const change=a.transition;
 if(!change||!change.ok||a.tasks.some(t=>t.taskId===change.id))return;
 const next=successor(change.before,a.tasks);
 if(next){
  aliases.inherit(a.brand,change.id,next.taskId);
  if(a.id===change.id)a.id=next.taskId;
  if(a.sentTaskId===change.id)a.sentTaskId=next.taskId;
  a.transition=null
 }else if(clock>change.until){
  a.transition=null;
  if(a.id===change.id){a.id=null;notice('请选择新会话，草稿已保留')}
 }
}
function snapshot(s,atImpact=false){
 for(const f of flights){
  if(f.task&&!s.agents.some(g=>g.agentBrand===f.a.brand&&g.tasks.some(t=>t.taskId===f.task.taskId)))f.invalid=true
 }
 if(locked()&&!atImpact){queued=s;return}
 queued=null;
 const previous=order.join(),oldList=selected?.tasks.map(t=>[t.taskId,t.title]),oldId=selected?.id;
 const prevMacAsr=macAsrReady;
 const prevCapsJson=JSON.stringify(hostCaps);
 hostCaps=s.capabilities||{};
 if(hostCaps.transport)transportMode=hostCaps.transport;
 macAsrReady=Boolean(hostCaps.localAsr);
 macAsrEngine=hostCaps.localAsrEngine||'';
 if(prevMacAsr!==macAsrReady&&!$('shade').hidden&&tab===1&&editKind==null)render(1,true);
 if(prevCapsJson!==JSON.stringify(hostCaps)&&!$('shade').hidden&&tab===2)render(2,true);
 const groups=new Map();
 for(const g of s.agents){
  if(!groups.has(g.agentBrand))groups.set(g.agentBrand,new Map());
  for(const t of g.tasks)if(t.agentBrand===g.agentBrand)groups.get(g.agentBrand).set(t.taskId,t)
 }
 order=[];
 for(const [brand,items] of groups){
  let a=residents.find(b=>b.brand===brand);
  if(!a){
   const p=profile(brand);
   a=resident(residents.length,p.art,brand,p.label,p.generic);
   a.chat=p.chat;residents.push(a)
  }
  order.push(a.i);
  a.tasks=[...items.values()];
  const recent=Math.max(0,...a.tasks.map(t=>t.updatedAt));
  if(!a.initialized){a.recent=recent;a.initialized=true}
  else if(recent>a.updated)a.recent=Math.max(a.recent,recent);
  a.updated=recent;serial=Math.max(serial,recent);
  const created=a.tasks.find(t=>t.taskId.startsWith('new:'));
  if(created&&(a.creating||a.id===undefined)){
   if(a.creating){aliases.set(a.brand,created.taskId,'');beginChat(a)}
   a.id=created.taskId;a.creating=false;a.transition=null
  }
  reconcile(a);
  if(a.id===undefined)a.id=a.tasks[0]?.taskId;
  else if(a.id&&!currentTask(a)&&a.transition?.id!==a.id){
   a.id=null;
   if(a===selected)notice('原目标已关闭，草稿已保留，请重新选择')
  }
  showStatus(a)
 }
 for(const a of residents)if(!order.includes(a.i)){
  a.tasks=[];a.id=undefined;a.transition=null;a.creating=false;Object.assign(a,deskState())
 }
 if(selected&&!order.includes(selected.i)){
  selected=null;notice('原目标已关闭，草稿已保留，请重新选择')
 }
 if(initial){
  selected=online().find(a=>!a.sleeping&&currentTask(a));
  if(selected)initial=false
 }
 roster();refreshStatus();
 const rosterChanged=previous!==order.join();
 if(!$('veil').hidden){
  if(rosterChanged)renderAgents();
  if(rosterChanged||oldId!==selected?.id||
    JSON.stringify(oldList)!==JSON.stringify(selected?.tasks.map(t=>[t.taskId,t.title])))listSessions()
 }
 if(rosterChanged&&!$('shade').hidden&&tab===2)render(2,true)
}
function taskFor(a,p){
 return a&&p.type==='rest'?restTask(a):currentTask(a)
}
function beginChat(a){
 a.completedBadge=false;
 if(a.state==='done'){a.state='idle';a.until=0}
 if(a.seated&&a.state==='idle')a.seatedSince=clock
}
function settleBody(p,ok){
 if(!p.ticket)return;
 const recovered=drafts.settle(p.ticket,ok,revision,!recording()&&!draft.value&&view!=='edit');
 if(recovered)draft.value=recovered
}
function parkDraft(){
 drafts.park(draft.value);draft.value='';revision++
}
async function deliver(a,t,p,submit){
 if(busy()||!connected||!t||!a.tasks.some(v=>v.taskId===t.taskId)){
  settleBody(p,false);syncNote();notice('目标不可用，草稿已保留');return
 }
 const msg=isMessage(p),creating=p.type==='create',deciding=p.type==='approve'||p.type==='reject';
 if(creating){
  if(a.creating)return;
  a.creating=true;
  setTimeout(()=>a.creating=false,8000)
 }
 if(msg&&t.taskId.startsWith('new:')){
  a.transition={id:t.taskId,before:a.tasks.map(v=>v.taskId),ok:false,until:clock+12}
 }
 const wasConnected=epoch;
 sending=true;syncNote();
 if(msg){
  // Sending itself seats the selected agent. Submit mode marks real work,
  // fill-only mode leaves an idle but available desk seat.
  sentToDesk(a,t.taskId,clock,submit);
  roster(a);say(a,'接稳啦，正在送！');flash(a,'发送中')
 }
 let error;
 try{error=await link.send(t,p.type,p.text??'',submit)}
 catch{error='发送失败，草稿已保留'}
 if(disposed)return;
 sending=false;
 settleBody(p,!error&&wasConnected===epoch&&(currentTask(a)?.taskId===t.taskId||a.transition?.id===t.taskId));
 if(wasConnected!==epoch&&!error){notice('连接已中断，草稿已保留');syncNote();return}
 if(error){
  if(creating)a.creating=false;
  if(msg)a.transition=null;
  const shown=deciding&&error.includes('找不到')?'电脑端确认框已关闭或已处理':error;
  say(a,deciding?'确认框不在啦。':'没送到，再看看？');flash(a,deciding?'已失效':'未送达');notice(shown);haptic('error')
 }else if(msg){
  // Repeat the lifecycle transition after ACK in case the host changed state during delivery.
  sentToDesk(a,t.taskId,clock,submit);
  roster(a);
  if(a.transition){
   a.transition.ok=true;reconcile(a);
   if(!$('veil').hidden&&selected===a)listSessions()
  }
  say(a,submit?'收到，开工啦！':'填好啦！');flash(a,'已送达');haptic('delivered');play('delivered')
 }else if(deciding){
  const approved=p.type==='approve';
  const pending=a.tasks.find(v=>v.taskId===t.taskId);
  if(pending?.status==='waiting'){
   delete pending.pendingApproval;
   pending.status=approved?'busy':'idle';
   if(!approved){a.interrupted=true;a.state='idle'}
   showStatus(a)
  }
  roster();
  if(!a.sleeping){say(a,approved?'收到，继续推进！':'好，已取消这一步。');flash(a,approved?'已允许':'已拒绝')}
  haptic('delivered');play('delivered')
 }else if(!creating){
  if(a.tasks.some(v=>v.taskId!==t.taskId&&v.status!=='idle')){
   say(a,'这边暂停啦。');flash(a,'已暂停');haptic('rest')
  }else{
   a.interrupted=true;rest(a)
  }
 }
 refreshStatus();syncNote()
}

const lines=[
 ['耳朵收到新灵感！','这颗星归你啦。','窗边有只小麻雀！'],
 ['龙角充好电啦。','给你留了一颗糖。','翅膀借你挡风。'],
 ['读到一段好句子。','书签又藏哪儿了？','翻页声真好听。'],
 ['咕噜，浮上来啦！','今天的海好蓝。','捞到一条新思路！'],
 ['围巾分你一半。','烤红薯要不要？','这杯茶还热着。'],
 ['耳机里在下小雨。','节拍对上啦！','一起搭把手？'],
 ['王冠有点歪啦。','今天谁讲冷笑话？','这个梗我接得住！'],
 ['月亮替我值班。','长文读到尾声啦。','夜风正好翻页。'],
 ['猜个灯谜吧？','风把云吹散了。','我有一千个问题。'],
 ['尾巴要晒太阳。','让我再想三秒。','猜到下一步啦。'],
 ['光标在等你。','补全一颗小星星。','缩进对齐啦！'],
 ['提示符眨眼啦。','等一阵小小的风。','今天也很安静。']
];
const standby=['就位啦，活呢？','先喝口茶等你派活～','我在这儿，随时开工！'];
const banter=[['你写界面我写测试？','好嘞，饼干对半分！'],['最后一行交给你？','成交，咖啡归我！'],['这个名字好难取。','先叫它小布丁？']];
let nextTalk=8+Math.random()*3,round=0,reply;
function chatter(){
 if(minimal||document.hidden||!people.length){reply=null;return}
 if(reply&&clock>=reply.at){
  if(people.includes(reply.a)&&reply.a.state==='work'&&speech===reply.first)say(reply.a,reply.line,2);
  reply=null
 }
 if(clock<nextTalk||clock<speech?.until)return;
 const awake=people.filter(a=>a.state!=='nap'&&!dozing(a));
 if(!awake.length)return;
 nextTalk=clock+8+Math.random()*3;
 const working=team.filter(a=>a.state==='work');
 if(working.length>1&&round%3===0){
  const [line,answer]=banter[Math.floor(round/3)%banter.length];
  say(working[0],line,2);reply={a:working[1],line:answer,at:clock+2.12,first:speech}
 }else{
  const a=awake[round%awake.length],pool=a.seated&&a.state==='idle'&&!a.completedBadge?standby:lines[a.art];
  say(a,pool[a.turnOfPhrase++%pool.length],2)
 }
 round++
}
function roster(focus){
 const next=seats(online(),focus);
 const pending=next.filter(a=>!people.includes(a));
 const incoming=new Set(pending);
 const old=people;
 people=old.map(a=>next.includes(a)?a:pending.shift()).filter(Boolean).concat(pending);
 team=team.filter(a=>people.includes(a)&&a.seated);
 for(const a of people){
  loadArt(a);
  if(a.seated&&!team.includes(a))team.push(a)
 }
 const used=new Set(people.filter(a=>!incoming.has(a)&&!a.seated&&a.place>=0).map(a=>a.place));
 for(const a of people){
  if(a.seated){a.place=-1;a.walk=false}
  else if(incoming.has(a)||a.place<0){
   const p=[0,1,2,3,4,6,7].find(v=>!used.has(v));
   used.add(p);destination(a,p)
  }
 }
 arrange();
 for(const a of incoming){
  a.x=a.cx=a.tx;a.y=a.cy=a.ty;a.size=76;a.walk=false;
  a.vx=a.vy=a.angle=a.spin=0;a.desk=a.seated?1:0;
  a.entered=old.length?clock:-2
 }
 if(!live&&initial){selected=people[0];initial=false}
 $('empty').hidden=!!people.length||(live&&!connected&&!showOffline);
 if(minimal&&old.length===people.length&&old.every((a,i)=>a===people[i]))refreshStatus();else cards();
 syncNote()
}
function pick(a,focus=false){
 if(!a)return;
 initial=false;
 if(a.sleeping)changeRoom(a,false);
 selected=a;a.recent=++serial;
 if(focus){
  if(currentTask(a)&&connected)link?.focus(currentTask(a));
  say(a,['耳朵竖好啦！','我在，交给我吧！','书签放好啦。','浮上来啦！'][a.art%4])
 }
 if(!people.includes(a))roster(a);
 for(const b of people)b.card?.setAttribute('aria-pressed',a===b);
 syncNote()
}
function syncNote(){
 const t=currentTask(selected),p=payload(),blocked=locked();
 const preview=p.type==='quick'||p.type==='rest';
 const target=$('target');
 for(const img of [target.querySelector('img'),$('reviewTarget').firstChild]){
  img.hidden=!selected;
  if(!selected)continue;
  if(img.src!==selected.face.src)img.src=selected.face.src;
  img.classList.toggle('mark',selected.face===selected.mark)
 }
 target.firstChild.hidden=!selected;
 const name=selected?.name??'选目标';
 const short={Antigravity:'AG',ChatGPT:'GPT',WorkBuddy:'Buddy',DeepSeek:'Deep',Terminal:'终端','Claude Code':'Claude'};
 target.querySelector('span').textContent=short[name]??name;
 target.setAttribute('aria-label',selected?selected.name+' · '+title(selected):'选择会话');
 const showDraft=draft.value.trim();
 const editing=document.activeElement===draft;
 view=recordingFrom??(editing?'edit':p.type==='toy'?'volley':preview||showDraft?'review':'idle');
 const volley=view==='volley',review=view==='review',idle=view==='idle';
 home.dataset.stage=view;
 home.classList.toggle('volley',volley);
 home.classList.toggle('recording',recording());
 home.classList.toggle('folded',!!fold);
 $('dock').hidden=!idle;
 $('sling').hidden=drawerOpen||!volley&&!review;
 $('note').hidden=drawerOpen||!review&&!editing||!!fold||!!aim;
 $('draftPreview').hidden=!preview;
 $('draftPreview').textContent=preview?p.text||'星星枕 · 送去休息一次':'';
 draft.hidden=preview;draft.readOnly=recording();
 $('clear').textContent=preview?'退出':'清空';
 $('clear').disabled=blocked||!preview&&!draft.value;
 $('auto').hidden=p.type==='rest';
 [...$('auto').children].forEach((b,i)=>{
  b.disabled=!t||blocked;b.setAttribute('aria-pressed',String(!!submitFor(t)===(i===0)))
 });
 $('resume').hidden=preview||editing;
 $('resume').setAttribute('aria-pressed',String(recordingFrom==='review'&&dictating.held()));
 $('finishEdit').hidden=!editing;
 $('esc').disabled=!t||!connected||busy()||blocked;
 $('restOnce').disabled=!selected||busy()||blocked;
 $('trayToggle').disabled=blocked;
 $('keyboard').disabled=blocked;
 $('keyboard').classList.toggle('saved',drafts.saved);
 $('keyboard').setAttribute('aria-label',drafts.saved?'键盘打字，继续草稿':'键盘打字');
 $('pull').disabled=drawerOpen||recording()||composing||!people.length&&!volley;
 $('send').disabled=(!t&&p.type!=='rest')||!connected||busy()||blocked||composing||!selected||isMessage(p)&&!p.text.trim();
 $('send').setAttribute('aria-label',p.type==='rest'?'送去休息一次':'直接送出');
 $('volley').hidden=!volley;
 if(volley){
  const name=$('volley').querySelector('b');
  if(+name.dataset.kind!==prop){
   name.dataset.kind=prop;name.textContent=props[prop]+' · 连发';name.prepend(icon(prop))
  }
  updateBounce()
 }
 const paper=ball?'纸团':'纸飞机';
 $('pull').setAttribute('aria-label',p.type==='body'?'轻点折成'+paper+'，下拉发射':'拉弦发射'+props[prop]);
 $('pullHint').textContent=volley?'下拉连发':fold?'按住下拉，瞄准室友':preview?'下拉瞄准，松手发射':'轻点折成'+paper+'，下拉发射';
 $('reviewTarget').hidden=$('reviewBox').hidden=volley||!!fold;
 $('unfold').hidden=!fold;
 const flag=$('aimFlag');
 flag.hidden=!aim?.ready||volley;
 if(!flag.hidden){
  const a=aim.a,task=taskFor(a,p);
  flag.children[0].textContent=a.name;
  flag.children[1].textContent=task?display(task):title(a);
  flag.children[2].textContent=p.type==='rest'?'休息一次':!task?'请选择会话':submitFor(task)?'送出即发':'只填不发'
 }
 renderApproval();
 resize()
}
let approvalSig='';
function renderApproval(){
 const root=$('approval');
 if(!root)return;
 const found=live&&connected?pickPendingApproval(online(),selected):null;
 if(!found){
  if(approvalSig){approvalSig='';root.hidden=true;root.replaceChildren()}
  return
 }
 const {agent:a,task:t}=found,info=t.pendingApproval||{};
 const sig=[a.brand,a.sleeping,t.taskId,info.summary||'',info.approveLabel||'',info.rejectLabel||'',busy()?1:0].join('\0');
 if(sig===approvalSig)return;
 approvalSig=sig;
 root.hidden=false;
 root.replaceChildren();
 const iconImg=a.mark.cloneNode();iconImg.alt='';root.append(iconImg);
 const body=node(root,'div','approval-body');
 node(body,'b','',a.name+(a.sleeping?' · 敲门求拍板':' · 等你拍板'));
 node(body,'span','',info.summary||'电脑端正等待确认');
 const actions=node(root,'div','approval-actions');
 const rejectBtn=button(actions,info.rejectLabel||'拒绝',null,()=>{
  if(locked())return;haptic('tap');void deliver(a,t,{type:'reject'},false)
 });
 rejectBtn.className='reject';rejectBtn.disabled=busy();
 const approveBtn=button(actions,info.approveLabel||'允许',null,()=>{
  if(locked())return;haptic('tap');void deliver(a,t,{type:'approve'},false)
 });
 approveBtn.className='approve';approveBtn.disabled=busy()
}
function pickBeforeClick(a){
 const same=selected===a;pick(a,true);if(same)openPicker()
}
function sizeCards(){
 const root=$('stations'),rows=Math.ceil(people.length/2);
 const height=layout.stationHeight,gap=height<340?8:12;
 root.style.top=layout.stationTop+'px';
 root.style.height=height+'px';
 if(!rows){root.onscroll=null;return}
 // Short screens can run out of room for three 44px rows. Scroll within
 // the available space instead of extending tap targets under the approval.
 const fit=Math.floor((height-gap*(rows-1))/rows);
 const scrollable=fit<44;
 const h=scrollable?52:Math.min([0,203,188,143][rows],fit);
 root.classList.toggle('scrollable',scrollable);
 root.style.setProperty('--height',h+'px');
 root.style.setProperty('--icon',Math.min([0,65,55,43][rows],Math.max(20,h-70))+'px');
 root.style.rowGap=gap+'px';
 root.classList.toggle('compact',h<130);
 root.classList.toggle('tiny',h<80);
 function positionCards(){
  const offset=scrollable?-root.scrollTop:(height-rows*h-(rows-1)*gap)/2;
  for(const [i,a] of people.entries()){
   a.cardX=people.length%2&&i===people.length-1?195:i%2?286:104;
   a.cardY=layout.stationTop+offset+Math.floor(i/2)*(h+gap)+h/2
  }
 }
 positionCards();
 root.onscroll=scrollable?positionCards:null
}
function cards(){
 const root=$('stations');root.replaceChildren();
 if(!minimal)return;
 sizeCards();
 for(const [i,a] of people.entries()){
  const cell=node(root,'div','station-slot');
  const b=button(cell,'',a===selected,()=>{
   if(locked())return;
   pickBeforeClick(a)
  });
  b.className='station';b.dataset.agent=a.key;b.dataset.status=a.state;
  b.append(a.mark.cloneNode());node(b,'b','',a.name);node(b,'small','',title(a));node(b,'span','seat');node(b,'em');
  a.card=b;cardStatus(a);
  const moon=button(cell,'',null,()=>{
   if(!locked()&&!composing)shoot(a,{type:'rest',kind:PILLOW})
  });
  moon.className='rest-card';moon.setAttribute('aria-label',a.name+' 休息');moon.append(symbol('moon'));
  if(!reducedMotion?.matches&&clock-a.entered<.25)b.animate?.([{opacity:0,transform:'translateY(9px)'},{opacity:1,transform:'none'}],{duration:235})
 }
}
function flash(a,label,duration=1200){
 if(!minimal||!a.card)return;
 const tag=a.card.querySelector('em');
 tag.textContent=label;
 const id=tag.dataset.id=String(clock);
 setTimeout(()=>{if(id===tag.dataset.id)tag.textContent=''},duration);
 a.ripple=clock;
 if(!reducedMotion?.matches)a.card.animate?.([{transform:'scale(1)'},{transform:'scale(.957)'},{transform:'scale(1.018)'},{transform:'scale(1)'}],{duration:430,easing:'ease-out'})
}
let clickTimer,editingRow=false,asleepOpen=false,managingSleep=false;
const sleepDrag=bindSleepDrag($('awakeAgents'),$('sleepZone'),$('sleepHint'),listener.signal,()=>haptic('lift'));
function popup(open){
 clearTimeout(clickTimer);
 sleepDrag.cancel();
 $('veil').hidden=!open;$('target').setAttribute('aria-expanded',open)
}
function openPicker(){
 if(locked())return;
 if(!order.length)return openSettings(2);
 managingSleep=false;asleepOpen=online().every(a=>a.sleeping);
 draft.blur();popup(true);
 renderAgents(selected);listSessions()
}
function toggleManagement(){
 managingSleep=!managingSleep;
 if(managingSleep)asleepOpen=true;
 haptic('tap');renderAgents()
}
$('manageSleep').onclick=toggleManagement;
$('sleepToggle').onclick=()=>{
 if(!online().some(a=>a.sleeping))return toggleManagement();
 asleepOpen=!asleepOpen;haptic('tap');renderAgents()
};
function moveAgent(a){
 const toSleep=!a.sleeping;
 const clearTarget=toSleep&&selected===a;
 changeRoom(a,toSleep);
 if(toSleep&&(managingSleep||online().every(v=>v.sleeping)))asleepOpen=true;
 renderAgents(a);
 if(clearTarget)listSessions()
}
function addAgentButton(root,a){
 const row=node(root,'div','agent-row');
 const b=button(row,'',a===selected,()=>{
  const waking=a.sleeping;
  pick(a,true);
  if(waking)renderAgents(a);
  listSessions()
 });
 b.dataset.agent=a.key;b.dataset.status=a.state;
 if(!managingSleep)b.append(a.mark.cloneNode());
 node(b,'span','',a.brand);
 if(a.sleeping){
  b.classList.add('asleep');
  b.setAttribute('aria-label','唤醒并切换到 '+a.brand)
 }
 if(managingSleep){
  const action=button(row,'',null,()=>moveAgent(a));
  action.className='sleep-action';
  action.title=(a.sleeping?'唤醒 ':'休眠 ')+a.brand;
  action.setAttribute('aria-label',action.title);
  node(action,'i','',a.sleeping?'☀️':'🌙')
 }else if(a.sleeping)node(b,'i','little-moon','🌙');
 else{
  node(b,'i','dot');
  b.onpointerdown=e=>sleepDrag.start(e,()=>moveAgent(a))
 }
 return b
}
function renderAgents(reveal){
 clearTimeout(clickTimer);
 sleepDrag.cancel();
 const {awake,asleep}=partitionAgents(online());
 if(!asleep.length)asleepOpen=false;
 const toggle=$('sleepToggle'),manage=$('manageSleep');
 toggle.querySelector('span').textContent='休眠中 ('+asleep.length+')';
 toggle.querySelector('svg').toggleAttribute('hidden',!asleep.length);
 toggle.setAttribute('aria-expanded',String(asleepOpen));
 manage.textContent=managingSleep?'完成':'管理';
 manage.setAttribute('aria-pressed',String(managingSleep));
 let target;
 $('sleepingAgents').hidden=!asleepOpen;
 for(const [root,group] of [[$('awakeAgents'),awake],[$('sleepingAgents'),asleep]]){
  root.replaceChildren();
  if(root.hidden)continue;
  for(const a of group){
   const b=addAgentButton(root,a);
   if(a===reveal)target=b
  }
 }
 target?.scrollIntoView({block:'nearest'})
}
function rename(a,t,b){
 clearTimeout(clickTimer);
 if(editingRow||!b.isConnected)return;
 const input=document.createElement('input');
 input.id='rename';input.maxLength=80;input.autocomplete='off';
 input.setAttribute('aria-label','重命名会话');input.value=display(t);
 b.replaceWith(input);editingRow=true;
 let done=false;
 function finish(save){
  if(done)return;
  done=true;editingRow=false;
  if(save)aliases.set(a.brand,t.taskId,input.value);
  listSessions();syncNote();refreshStatus();resize()
 }
 input.onblur=()=>finish(true);
 input.onkeydown=e=>{
  e.stopPropagation();
  if(e.isComposing||e.keyCode===229)return;
  if(e.key==='Enter'||e.key==='Escape'){e.preventDefault();finish(e.key==='Enter')}
 };
 input.focus();input.select();input.setSelectionRange(0,input.value.length)
}
function listSessions(){
 clearTimeout(clickTimer);
 if(editingRow)return;
 const a=selected,root=$('sessions');
 for(const b of $('agents').querySelectorAll('button[data-agent]'))b.setAttribute('aria-pressed',b.dataset.agent===a?.key);
 root.replaceChildren();
 if(!a)return;
 for(const t of a.tasks){
  const current=t.taskId===a.id;
  const b=button(root,display(t),current,null);b.dataset.task=t.taskId;
  if(current)b.append(symbol('check'));
  let last=-Infinity;
  b.ondblclick=()=>rename(a,t,b);
  b.onclick=e=>{
   clearTimeout(clickTimer);
   const now=performance.now();
   if(now-last<=320){rename(a,t,b);return}
   last=now;
   if(current){
    clickTimer=setTimeout(()=>{if(live&&connected&&b.isConnected)link.focus(t)},325);
    return
   }
   clickTimer=setTimeout(()=>{
    if(!b.isConnected||selected!==a||!a.tasks.some(v=>v.taskId===t.taskId))return;
    a.id=t.taskId;beginChat(a);pick(a,true);popup(false);refreshStatus();flash(a,'已切换');play('tap')
   },325)
  }
 }
 if(a.chat&&a.tasks.length){
  button(root,'＋ 新会话',null,()=>{
   if(live){
    const anchor=currentTask(a)??a.tasks[0];
    if(!busy()&&connected)void deliver(a,anchor,{type:'create'},false);
    return
   }
   const n=a.tasks.length-sessions[a.i].length+1;
   a.id='demo:'+a.key+':new:'+n;
   a.tasks.push(mockTask(a,'新会话 '+n,a.id));beginChat(a);
   saveDemo();listSessions();syncNote();refreshStatus();play('tap');
   root.querySelector('[aria-pressed=true]').scrollIntoView({block:'nearest'})
  }).id='newChat'
 }
}
$('target').onclick=openPicker;
$('veil').onclick=e=>{if(e.target===$('veil'))popup(false)};

function badge(b,k){
 if(k===PILLOW)node(b,'span','emblem moon').append(symbol('moon'));
 else if(bindings[k])node(b,'span','emblem').append(symbol())
}
let focusToy=2;
function updateBounce(){
 [...$('bounce').children].forEach((b,i)=>b.setAttribute('aria-pressed',String(wild===!!i)));
 const toggle=$('volleyBounce');
 toggle.setAttribute('aria-pressed',String(wild));
 toggle.querySelector('span').textContent=wild?'全屏狂弹':'客厅轻弹'
}
function setBounce(next){
 if(locked())return;
 wild=next;save();updateBounce();haptic('tap')
}
function toolPage(n){
 drawerTab=minimal&&n===0?1:n;
 ['toys','chips','controls'].forEach((id,i)=>{
  const on=drawerTab===i;$(id).hidden=!on;
  $('toolTabs').children[i].setAttribute('aria-pressed',String(on))
 });
 if(!drawerTab)return syncToyTray($('tray'),view==='volley'?prop:focusToy)
}
const toolButtons=[$('trayToggle'),$('reviewBox'),$('volleyBox')];
function setDrawer(open){
 if(open&&(locked()||inKeyboard()||fold))return;
 drawerOpen=open;
 home.classList.toggle('tools-open',open);
 $('toolbox').hidden=$('toolShade').hidden=!open;
 for(const b of toolButtons)b.setAttribute('aria-expanded',String(open));
 // The shade blocks taps. Keep tab navigation off the controls behind it too.
 for(const el of [home.querySelector('header'),$('stations'),$('empty'),$('target'),$('voice'),$('keyboard')])el.inert=open;
 syncNote();
 if(open){
  taps.cancel();
  const current=toolPage(minimal?1:0);
  updateBounce();
  (current??$('toolTabs').children[drawerTab]).focus({preventScroll:true})
 }else{
  // Choosing a shortcut or a new toy can change the visible trigger.
  const id=view==='volley'?'volleyBox':view==='review'?'reviewBox':'trayToggle';
  $(id).focus({preventScroll:true})
 }
}
for(const b of toolButtons){
 if(b!==$('trayToggle'))b.prepend($('trayToggle').firstChild.cloneNode(true));
 b.onclick=()=>{setDrawer(!drawerOpen);play('tap');haptic('tap')}
}
$('reviewTarget').onclick=openPicker;
$('dock').onclick=e=>{if(e.target===$('dock')&&drawerOpen)setDrawer(false)};
$('closeTools').onclick=$('toolShade').onclick=()=>setDrawer(false);
[...$('toolTabs').children].slice(0,3).forEach((b,i)=>b.onclick=()=>toolPage(i));
[...$('bounce').children].forEach((b,i)=>b.onclick=()=>setBounce(!!i));
$('volleyBounce').onclick=()=>setBounce(!wild);
let swipe=null;
$('toolbox').onpointerdown=e=>{
 if(e.isPrimary)swipe={id:e.pointerId,...point(e)}
};
$('toolbox').onpointermove=e=>{
 if(swipe?.id!==e.pointerId)return;
 const p=point(e);
 if(Math.abs(p.x-swipe.x)>12){swipe=null;return}
 if(p.y-swipe.y>42&&!(e.target.closest('#chips')&&$('chips').scrollTop)){
  swipe=null;capturePointer(home,e.pointerId);setDrawer(false)
 }
};
$('toolbox').onpointerup=$('toolbox').onpointercancel=()=>swipe=null;
$('tray').onscroll=()=>{
 if(!drawerOpen||drawerTab!==0)return;
 const current=syncToyTray($('tray'));
 if(current)focusToy=+current.dataset.kind
};
function load(i){
 if(locked())return;
 prop=i;loadedAt=clock;fold=null;
 if(drawerOpen)setDrawer(false);else syncNote()
}
function choose(k){
 if(!drawerOpen)return;
 if(!bindings[k]&&k!==PILLOW)focusToy=k;
 load(k);play('tap');haptic('tap')
}
$('exitVolley').onclick=()=>{
 if(locked())return;
 parkDraft();load(-1);$('trayToggle').focus({preventScroll:true});haptic('tap')
};
function fillTray(){
 const track=$('tray'),chips=$('chips');
 track.replaceChildren();chips.replaceChildren();
 const list=[...new Set([...tray,...props.keys()])].filter(k=>k!==PILLOW&&!bindings[k]);
 if(!list.includes(focusToy))focusToy=list[0];
 if(!minimal)for(const k of list){
  const b=button(track,'',k===focusToy,()=>choose(k));
  b.dataset.kind=k;node(b,'span').append(icon(k));b.append(props[k])
 }
 if(!list.length)node(track,'small','','已全部绑定快捷语');
 for(const k of [PILLOW,...bindings.slice(0,PILLOW).keys()]){
  if(k!==PILLOW&&!bindings[k])continue;
  const b=button(chips,k===PILLOW?'星星枕 · 休息一次':bindings[k],null,()=>choose(k));
  b.dataset.kind=k;
  if(hasArt)b.prepend(icon(k));else b.prepend(symbol(k===PILLOW?'moon':'send'))
 }
 updateBounce();syncNote()
}
$('keyboard').onclick=()=>{
 if(locked()||drawerOpen)return;
 if(!draft.value.trim())draft.value=drafts.resume();
 $('note').hidden=draft.hidden=false;
 draft.focus({preventScroll:true})
};
$('finishEdit').onclick=()=>draft.blur();
draft.oncompositionstart=()=>{composing=true;syncNote()};
draft.oncompositionend=()=>{composing=false;syncNote()};
$('note').addEventListener('pointerdown',e=>{
 if(e.target.closest('button')&&document.activeElement===draft)e.preventDefault()
});
[...$('auto').children].forEach((b,i)=>b.onclick=()=>{
 const t=currentTask(selected);if(!t||locked())return;
 overrides.set(t.agentBrand+'::'+t.taskId,i===0);syncNote()
});
$('clear').onclick=()=>{
 if(locked())return;
 if(prop<0){revision++;draft.value='';draft.blur()}
 load(-1)
};
$('esc').onclick=()=>{
 if(locked()||!selected||busy())return;
 const t=currentTask(selected);
 if(t?.pendingApproval){notice('当前会话正在等待审批，请直接点允许或拒绝');return}
 setDrawer(false);
 if(live)void deliver(selected,t,{type:'escape'},false);else rest(selected)
};
$('restOnce').onclick=()=>{
 if(locked()||!selected||busy())return;
 setDrawer(false);shoot(selected,{type:'rest',kind:PILLOW})
};
draft.onkeydown=e=>{
 if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&!composing&&e.keyCode!==229){
  e.preventDefault();draft.blur()
 }
};
draft.oninput=()=>{revision++;syncNote()};
function autoSendDictated(){
 if(!draft.value.trim()||composing)return;
 if(!connected||busy()){notice(connected?'正在等待确认，文字已留在草稿':'电脑离线，文字已留在草稿');return}
 if(!selected||!currentTask(selected)){notice('请先选择会话，文字已留在草稿');return}
 shoot(selected,payload())
}
const {audio,play,unlock}=deckAudio({enabled:()=>sound,recording:()=>dictating.active(),signal:listener.signal});
const dictating=bindDictation($('voice'),draft,{
 audio,resumeAudio:unlock,ready:()=>!locked()&&!composing&&!drawerOpen&&!inKeyboard(),notice,signal:listener.signal,haptic,
 loadBody:()=>{
  if(recording())return;
  $('notice').hidden=true;
  taps.cancel();voiceBase=draft.value;recordingFrom=view
 },
 update:changed=>{if(changed)revision++;syncNote()},
 engine:()=>voiceEngine,pointerY:e=>point(e).y,
 canMacAsr:()=>{
  if(!live||!connected)return {ok:false,reason:'电脑未连接，无法使用电脑算力转写'};
  if(!macAsrReady)return {ok:false,reason:'电脑端离线语音尚未安装，请在电脑上运行 pnpm setup:mac-asr'};
  return {ok:true}
 },
 transcribeMac:(audioBase64,mime)=>link?.transcribe?link.transcribe(audioBase64,mime):Promise.resolve({ok:false,error:'电脑未连接'}),
 onTranscribing:busy=>{transcribing=busy},
 onDone:({heard,aborted})=>{
  voiceFx.resetMeter();
  recordingFrom=null;
  syncNote();
  if(!aborted&&heard&&voiceAutoSend)autoSendDictated()
 }
});
const resume=$('resume');
resume.onpointerdown=e=>{
 if(!e.isPrimary||locked()||e.button>0)return;
 e.preventDefault();capturePointer(resume,e.pointerId);dictating.begin(e)
};
resume.onpointermove=dictating.move;
resume.onpointercancel=resume.onlostpointercapture=dictating.interrupt;
resume.onpointerup=dictating.end;
resume.oncontextmenu=e=>e.preventDefault();
resume.onkeydown=$('voice').onkeydown;resume.onkeyup=$('voice').onkeyup;
if(nativeVoice){
 const syncModel=st=>{
  if(!st)return;
  localModel=st;
  if(st.supported===false&&voiceEngine==='ios_local'){voiceEngine='system';save()}
  if(st.activeVariant==='small'||st.activeVariant==='turbo')localVariant=st.activeVariant;
  if(!$('shade').hidden&&tab===1&&editKind==null)render(1,true)
 };
 void Promise.resolve(nativeVoice.getLocalModelStatus?.()).then(syncModel).catch(()=>{});
 // Capacitor 9 native-bridge addListener returns a synchronous { remove } handle (not a Promise).
 void Promise.resolve(nativeVoice.addListener?.('localModelProgress',syncModel)).then(h=>{
  if(!h)return;
  if(disposed)void Promise.resolve(h.remove?.()).catch(()=>{});
  else localModelSub=h
 }).catch(()=>{});
 void Promise.resolve(nativeVoice.addListener?.('audioLevel',ev=>{
  if(dictating.held()&&voiceEngine!=='system')voiceFx.sample(ev?.level)
 })).then(h=>{
  if(!h)return;
  if(disposed)void Promise.resolve(h.remove?.()).catch(()=>{});
  else audioLevelSub=h
 }).catch(()=>{})
}
document.addEventListener('pointerdown',e=>{
 if(e.isPrimary&&(aim&&aim.id!==e.pointerId||hold&&hold.id!==e.pointerId||pouchHold&&pouchHold.id!==e.pointerId)){
  cancelInteractions()
 }
 if(!e.isPrimary&&locked()){cancelInteractions();e.preventDefault();return}
 if(e.target!==world)taps.commit();
 if(dictating.held())dictating.commit(e.isPrimary?e.pointerId:null);
 if(recording()&&!dictating.held()){e.preventDefault();e.stopPropagation();return}
 if(!e.target.closest('#note')&&document.activeElement===draft){
  draft.blur();e.preventDefault();e.stopPropagation()
 }
},{capture:true,signal:listener.signal});
function groupsByRoom(){
 const {awake,asleep}=partitionAgents(online());
 return [['在客厅',awake,false],['隔壁睡觉中',asleep,true]]
}
function changeRoom(a,asleep){
 // An all-asleep first snapshot has no default. Later snapshots must not
 // select a target on behalf of someone who is already managing the roster.
 initial=false;
 if(asleep){
  sleeping.add(a.brand);
  if(selected===a)selected=null;
  if(speech?.a===a)speech=null
 }else{
  sleeping.delete(a.brand);a.recent=++serial
 }
 save();roster(asleep?undefined:a);
 play(asleep?'rest':'tap');haptic(asleep?'rest':'tap');
 if(!asleep)say(a,'来啦！')
}
function portrait(root,a){
 const face=node(root,'span','portrait');
 face.append(a.mark.cloneNode());
 if(a.sleeping){
  root.classList.add('asleep');
  node(face,'i','little-moon','🌙')
 }
}
function openSettings(n){
 if(locked())return;
 popup(false);draft.blur();$('shade').hidden=false;slot=0;editKind=null;
 render(n);$('close').focus({preventScroll:true})
}
function dismiss(){
 if(editKind!=null)commitBinding();
 $('shade').hidden=true;editKind=null;
 $('settings').focus({preventScroll:true})
}
function commitBinding(){
 bindings[editKind]=$('binding').value.trim();save();load(-1);fillTray()
}
$('settings').onclick=()=>openSettings(0);$('empty').onclick=()=>openSettings(2);
$('close').onclick=dismiss;
$('shade').onclick=e=>{if(e.target===$('shade'))dismiss()};
document.addEventListener('keydown',e=>{
 if(e.key!=='Escape')return;
 if(drawerOpen)setDrawer(false);
 else if(fold||aim)cancelInteractions();
 else if(editKind!=null){editKind=null;render(1)}
 else if(!$('shade').hidden)dismiss();else popup(false)
},{signal:listener.signal});
[...$('tabs').children].forEach((b,i)=>b.onclick=()=>{if(editKind!=null)commitBinding();editKind=null;render(i)});
function render(i,keep=false){
 tab=i;
 [...$('tabs').children].forEach((b,j)=>b.setAttribute('aria-pressed',j===i));
 const root=$('options'),scroll=keep?root.scrollTop:0;
 root.replaceChildren();
 const heading=t=>node(root,'h3','',t);
 const group=()=>node(root,'div','group');
 const row=(g,t)=>node(g,'div','row',t);
 function grid(id,n){
  const g=node(root,'div','grid');g.id=id;g.style.setProperty('--cols',n);return g
 }
 function update(){save();applyStyle();render(i,true)}
 function segment(g,label,id,labels,value,change){
  const seg=node(row(g,label),'div','seg');seg.id=id;
  labels.forEach((s,j)=>button(seg,s,j===value,()=>{change(j);update()}))
 }
 function toggle(r,id,label,on,fn){
  const b=button(r,'',on,fn);b.id=id;b.className='toggle';b.setAttribute('aria-label',label);return b
 }
 function thing(b,k){const el=icon(k);el.className='thing';b.prepend(el);badge(b,k)}
 if(i===0){
  const g=group();
  if(hasArt)segment(g,'界面风格','mode',['AI 娘','极简'],+minimal,j=>{minimal=!!j;load(-1);speech=null;haptic('tap')});
  segment(g,'昼夜主题','light',['白天','夜晚'],+dark,j=>{dark=!!j;haptic('tap')});
  if(!minimal)segment(g,'角色大小','actorSize',['标准','偏大','大号'],size,j=>{size=j;arrange();haptic('tap')});
  if(!minimal){
   heading('房间');const views=grid('scenes',3);
   scenes.forEach(([name,day,night],j)=>{
    const b=button(views,name,j===decor,()=>{decor=j;haptic('tap');update()});
    const img=new Image();img.alt='';img.src=__DECK_ART_DIR__+'/'+(dark?night:day)+'.webp';b.prepend(img)
   });
  }
  heading('声音与触感');const sf=group();
  toggle(row(sf,'音效'),'sound','音效',sound,()=>{
   sound=!sound;if(sound){unlock();play('tap')}haptic('tap');update()
  });
  toggle(row(sf,'触感振动'),'haptics','触感振动',haptics,()=>{
   haptics=!haptics;if(haptics)haptic('launch');update()
  })
 }else if(i===1&&editKind==null){
  const launch=group();
  segment(launch,'正文发件','envelope',['纸飞机','纸团'],+ball,j=>ball=!!j);
  if(!minimal)segment(launch,'道具弹跳','toyBounce',['客厅轻弹','全屏狂弹'],+wild,j=>{wild=!!j;haptic('tap')});
  segment(launch,'收音外观','voiceStyle',['随昼夜','原生克制','灵动岛'],voiceStyles.indexOf(voiceStyle),j=>{
   voiceStyle=voiceStyles[j];haptic('tap')
  });
  {
   const engineOptions=availableVoiceEngines(!!nativeVoice,localModel);
   const engines=engineOptions.map(option=>option.value);
   if(!engines.includes(voiceEngine))voiceEngine='system';
   const engineLabels=engineOptions.map(option=>option.label);
   segment(launch,'语音引擎','voiceEngine',engineLabels,Math.max(0,engines.indexOf(voiceEngine)),j=>{
    voiceEngine=engines[j];
    dictating.cancel();
    haptic('tap')
   });
   if(voiceEngine==='ios_local'&&nativeVoice){
    const variants=['small','turbo'];
    segment(launch,'离线语音包','localVariant',['轻快 216M','高精 632M'],variants.indexOf(localVariant),j=>{
     localVariant=variants[j];haptic('tap')
    });
    const st=localModel;
    const busy=st.state==='downloading'||st.state==='loading';
    const hasVar=Array.isArray(st.downloadedVariants)&&st.downloadedVariants.includes(localVariant);
    const activeReady=hasVar&&st.activeVariant===localVariant&&!busy;
    const mr=row(launch,'');mr.className='row model-row';
    const info=node(mr,'div','model-info');
    if(st.state==='downloading'){
     const pct=Math.round((st.progress||0)*100);
     node(info,'span','',`正在下载 ${st.variant==='turbo'?'高精版':'轻快版'} · ${pct}%`);
     const bar=node(info,'div','model-bar');node(bar,'i').style.width=pct+'%'
    }else if(st.state==='loading'){
     node(info,'span','','正在预热离线语音包…');
     const bar=node(info,'div','model-bar');node(bar,'i').style.width='100%'
    }else if(activeReady){
     node(info,'span','model-ok','已就绪 · 完全离线不上云')
    }else if(hasVar){
     node(info,'span','','已下载 · 点右侧切换启用')
    }else{
     node(info,'span','','首次使用需下载离线语音包')
    }
    const acts=node(mr,'div','model-actions');
    if(!busy&&!activeReady){
     const dl=button(acts,hasVar?'启用':'下载',null,async()=>{
      haptic('tap');
      try{
       localModel={...localModel,state:'downloading',variant:localVariant,progress:0};
       render(1,true);
       const next=await nativeVoice.downloadLocalModel({variant:localVariant});
       localModel=next;save();render(1,true);notice('手机离线语音包已就绪')
      }catch(err){
       const msg=err&&typeof err==='object'&&'message' in err?String(err.message||''):'下载失败，请检查网络';
       notice(msg);
       void Promise.resolve(nativeVoice.getLocalModelStatus?.()).then(s=>{if(s){localModel=s;render(1,true)}}).catch(()=>{})
      }
     });
     dl.className='model-btn primary';dl.id='downloadLocalModel'
    }
    if(!busy&&hasVar){
     const del=button(acts,'清理',null,async()=>{
      haptic('tap');
      try{
       localModel=await nativeVoice.deleteLocalModel({variant:localVariant});
       render(1,true);notice('已清理该离线语音包')
      }catch{notice('清理失败，请稍后重试')}
     });
     del.className='model-btn danger';del.id='deleteLocalModel'
    }
   }else if(voiceEngine==='mac_local'){
    const mr=row(launch,'电脑算力');mr.className='row model-row';
    const text=!live||!connected?'连接电脑后可用':macAsrReady?'已就绪 · 本地离线中文模型':'未安装（电脑运行 pnpm setup:mac-asr）';
    node(mr,'span',macAsrReady&&connected?'model-ok':'model-muted',text).id='macAsrStatus'
   }
   segment(launch,'说完后','voiceAfter',['先核对','直接发出'],+voiceAutoSend,j=>{
    voiceAutoSend=!!j;haptic('tap')
   })
  }
  if(!minimal){
  heading('常用托盘');const rowSlots=grid('slots',6);
  tray.forEach((k,j)=>{
   const b=button(rowSlots,'',j===slot,()=>{slot=j;render(1,true)});b.setAttribute('aria-label',props[k]);thing(b,k)
  });
  heading('替换道具');const g=grid('gifts',6);
  props.forEach((name,j)=>{
   const b=button(g,'',tray.includes(j),()=>{
    const old=tray.indexOf(j);if(old>=0)tray[old]=tray[slot];
    tray[slot]=j;slot=(slot+1)%6;load(-1);update()
   });b.setAttribute('aria-label',name);thing(b,j)
  });
  }
  heading('快捷提示词');const list=grid('shortcuts',4);
  props.forEach((name,j)=>{
   if(j===PILLOW)return;
   const b=button(list,name,!!bindings[j],()=>{editKind=j;render(1)});b.dataset.kind=j;thing(b,j)
  })
 }else if(i===1){
  const k=editKind;
  const back=button(root,'‹  '+props[k],null,()=>{commitBinding();editKind=null;render(1)});back.id='back';
  const input=node(root,'textarea');input.id='binding';input.placeholder='快捷提示词';input.maxLength=40;input.value=bindings[k];input.onfocus=input.onblur=resize;
  const actions=node(root,'div','actions');
  const savePhrase=()=>{commitBinding();editKind=null;render(1)};
  button(actions,'清除',null,()=>{input.value='';savePhrase()}).className='action';
  button(actions,'保存',null,savePhrase).className='action primary';
  const presets=group();
  for(const sentence of ['继续推进，把边界顺手查完','换个思路重做','帮我总结成三条']){
   button(row(presets,''),sentence,null,()=>{input.value=sentence}).className='action'
  }
 }else{
  if(exit){
   heading('连接与设备');
   const dev=group();dev.id='device';
   if(live){
    const r=row(dev,'');r.classList.add('device');
    node(r,'span','',(host||'电脑')+' · '+(connected?'在线':'离线')).id='deviceHost';
    const badges=node(r,'div','device-badges');
    if(connected){
     const via=hostCaps.transport||transportMode;
     if(via)node(badges,'span','device-badge '+(via==='lan'?'lan':'relay'),via==='lan'?'同 Wi-Fi 直连':'公网加密');
     const roleLabel=hostCaps.callerRole==='admin'?'主控 App':'普通端';
     node(badges,'span','device-badge '+(hostCaps.callerRole==='admin'?'admin':'member'),roleLabel);
    }
    node(row(dev,'核对码'),'b','',code||'—').id='deviceCode';
    if(connected){
     const healthRow=row(dev,'电脑状态');healthRow.classList.add('health-row');
     const issues=[];
     if(hostCaps.helperReady===false)issues.push('辅助程序未编译（电脑跑 pnpm build）');
     else if(hostCaps.accessibilityGranted===false)issues.push('未开辅助功能权限');
     const summary=issues.length?issues.join(' · '):('辅助正常'+(macAsrReady?' · 离线语音就绪':' · 离线语音未装'));
     node(healthRow,'span',issues.length?'health-warn':'model-ok',summary).id='hostHealthSummary';
    }
    const showAdmin=connected&&hostCaps.callerRole==='admin'&&canManageDevices!==false;
    if(showAdmin&&link?.admin){
     toggle(row(dev,'锁定新设备加入'),'pairingLock','锁定新设备加入',Boolean(hostCaps.pairingLocked),async()=>{
      const nextLock=!hostCaps.pairingLocked;
      haptic('tap');
      const res=await link.admin({action:'set_pairing_lock',locked:nextLock});
      if(res.ok){
       hostCaps={...hostCaps,pairingLocked:Boolean(res.response?.pairingLocked)};
       if(res.response?.canManageDevices!==undefined)canManageDevices=res.response.canManageDevices;
       notice(nextLock?'已锁定：新设备无法通过旧二维码加入':'已开放新设备配对');
       render(2,true);
      }else{
       if(res.response?.reasonCode==='FORBIDDEN')canManageDevices=false;
       notice(res.error||'切换配对锁失败');
       render(2,true);
      }
     });
     const devCount=typeof hostCaps.trustedDeviceCount==='number'?`（${hostCaps.trustedDeviceCount} 台）`:'';
     const mgrBtn=button(dev,(devicesOpen?'收起已配对设备':'管理已配对设备')+devCount,null,async()=>{
      haptic('tap');
      if(devicesOpen){devicesOpen=false;render(2,true);return}
      devicesOpen=true;devicesBusy=true;render(2,true);
      const res=await link.admin({action:'list_devices'});
      devicesBusy=false;
      if(res.ok&&res.response?.devices){
       managedDevices=res.response.devices;
       if(res.response.canManageDevices!==undefined)canManageDevices=res.response.canManageDevices;
      }else{
       notice(res.error||'读取设备列表失败');
      }
      render(2,true);
     });
     mgrBtn.id='manageDevices';mgrBtn.className='device-manage-toggle';
     if(devicesOpen){
      const box=node(dev,'div','managed-list');box.id='managedDevices';
      if(devicesBusy){
       node(box,'p','room-empty','正在读取已配对设备…');
      }else if(!managedDevices?.length){
       node(box,'p','room-empty','暂无已配对设备记录');
      }else{
       for(const d of managedDevices){
        const dr=node(box,'div','managed-item');
        const meta=node(dr,'div','managed-meta');
        const label=trustedDeviceDisplayName(d.deviceName,d.clientType)+(d.isCurrent?'（本机）':'');
        node(meta,'b','',label);
        const sub=(d.role==='admin'?'主控':'普通')+' · '+(d.revokedAt?'已撤销':'已信任')+' · '+d.deviceId.slice(0,8);
        node(meta,'small','',sub);
        if(!d.isCurrent&&!d.revokedAt&&canManageDevices!==false){
         const kick=button(dr,'踢出',null,async()=>{
          haptic('tap');
          const res=await link.admin({action:'revoke_device',targetDeviceId:d.deviceId});
          if(res.ok){
           managedDevices=res.response?.devices??managedDevices;
           notice('已撤销该设备权限并断开连接');
           render(2,true);
          }else{
           if(res.response?.reasonCode==='FORBIDDEN')canManageDevices=false;
           notice(res.error||'撤销失败');
           render(2,true);
          }
         });
         kick.className='model-btn danger';
        }
       }
      }
     }
    }
    if(copyPairing){
     button(dev,'复制配对链接',null,async()=>{
      try{await copyPairing();notice('已复制普通配对链接（不含主控权限）')}
      catch{notice('复制失败，请检查剪贴板权限')}
     }).id='copyPairing';
    }
   }
   button(dev,live?'退出重配':'连接电脑',null,exit).id=live?'unpair':'pairFromSettings'
  }
  for(const [name,grouped,asleep] of groupsByRoom()){
   heading(name+' · '+grouped.length);
   const g=group();g.classList.add('tenants');
   if(!grouped.length)node(g,'p','room-empty',asleep?'还没有人睡觉':minimal?'暂无在线 Agent':'客厅暂时没人');
   for(const a of grouped){
    const r=row(g,'');portrait(r,a);node(r,'b','',a.brand);
    const sw=toggle(r,'lounge-'+a.i,a.name+' 在客厅',!asleep,()=>{
     changeRoom(a,!asleep);render(2,true)
    });
    sw.dataset.agent=a.key
   }
  }
 }
 root.scrollTop=scroll
}

let tray=Array.isArray(saved.tray)&&saved.tray.length===6&&new Set(saved.tray).size===6&&saved.tray.every(i=>valid(i,12))?saved.tray:[5,3,2,7,6,1];
if(!saved.trayVersion&&tray.every((k,i)=>k===i))tray=[1,2,3,4,5,PILLOW];
const residents=live?[]:mockResidents();
let order=live?[]:residents.map(a=>a.i);
let hapticLabel;
function ensureHaptic(){
 if(hapticLabel&&hapticLabel.isConnected)return hapticLabel;
 let host=document.getElementById('hapticHost');
 if(!host){
  host=document.createElement('div');host.id='hapticHost';
  const sw=document.createElement('input');sw.type='checkbox';sw.id='hapticSwitch';sw.tabIndex=-1;sw.setAttribute('switch','');
  const lb=document.createElement('label');lb.htmlFor='hapticSwitch';lb.textContent='h';
  host.append(sw,lb);document.body.append(host);hapticLabel=lb;
 }else{
  hapticLabel=host.querySelector('label');
 }
 return hapticLabel;
}
const nativeHaptics=()=>window.Capacitor?.isNativePlatform?.()?window.Capacitor.Plugins?.Haptics:null;
function haptic(kind='tap'){
 if(!haptics)return;
 const native=nativeHaptics();
 if(native){
  try{
   if(kind==='selectStart'){void native.selectionStart?.().catch(()=>{});void native.impact?.({style:'LIGHT'}).catch(()=>{});return}
   if(kind==='tick'){void native.selectionChanged?.().catch(()=>{});return}
   if(kind==='selectEnd'){void native.selectionEnd?.().catch(()=>{});return}
   if(kind==='delivered'){void native.notification?.({type:'SUCCESS'}).catch(()=>{});return}
   if(kind==='wait'){void native.notification?.({type:'WARNING'}).catch(()=>{});return}
   if(kind==='error'){void native.notification?.({type:'ERROR'}).catch(()=>{});return}
   if(kind==='hit'){void native.impact?.({style:'HEAVY'}).catch(()=>{});return}
   if(kind==='launch'||kind==='lift'||kind==='voice'){void native.impact?.({style:'MEDIUM'}).catch(()=>{});return}
   void native.impact?.({style:'LIGHT'}).catch(()=>{});
  }catch{/* native haptics unavailable on this device */}
  return
 }
 const patterns={tap:8,tick:6,lift:14,drop:10,voice:12,wait:[14,40,14],launch:[14,22,10],hit:[12,24,18],delivered:[10,28,16],rest:[10,30,10],error:[28,36,28]};
 if(navigator.vibrate){try{navigator.vibrate(patterns[kind]??10)}catch{/* browser blocked vibration API */}}
 const label=ensureHaptic();
 if(label){
  const focused=document.activeElement;
  try{label.click()}catch{/* synthetic haptic switch click ignored */}
  // Some browsers focus the hidden checkbox on a programmatic label click.
  if(document.activeElement===label.control){
   if(focused===document.body)label.control.blur();
   else focused?.focus({preventScroll:true})
  }
 }
}
function loadArt(a){
 if(!hasArt||a.sprite)return;
 a.sprite=asset(a.look+'.webp');a.motion=asset(a.look+'-motion.webp')
}
function button(parent,label,pressed,fn){
 const el=document.createElement('button');
 el.textContent=label;
 if(pressed!=null)el.setAttribute('aria-pressed',pressed);
 el.onclick=fn;parent.append(el);return el
}
function icon(i){
 const el=document.createElement('i');
 if(!hasArt){el.textContent=props[i].slice(0,2);return el}
 el.style.backgroundImage='url('+__DECK_ART_DIR__+'/'+(i<6?'goods':'surprise')+'.webp)';
 el.style.backgroundPosition=i%3*50+'% '+(i%6>2?100:0)+'%';
 return el
}
function destination(a,p,walk=false){
 a.place=p;[a.tx,a.ty]=slots[p];a.walk=walk;a.turn=a.tx<a.x
}
function vacant(a,x,y){
 return slots.map(([sx,sy],i)=>({i,d:Math.hypot(x-sx,y-sy)}))
 .filter(p=>!people.some(b=>b!==a&&b.place===p.i))
 .sort((p,q)=>p.d-q.d)[0].i
}
function arrange(){
 const n=team.length;
 if(n>=4){
  for(const a of people)if(a.place>=2){
   const open=[0,1,7].find(i=>!people.some(b=>b.place===i));
   if(open!=null)destination(a,open)
  }
 }
 team.forEach((a,i)=>{
  const row=n>3?Math.floor(i/3):0,len=row?n-3:Math.min(3,n);
  const gap=len===2?Math.min(130,108*Math.max(1,actorScale())):Math.min(116,108*Math.max(1,actorScale()));
  a.tx=195+(i%3-(len-1)/2)*gap+(n>3?(row?19:-19):0);a.ty=n>3?(row?490:353):440
 })
}
function assign(a,place){
 if(place<0){
  takeSeat(a,clock);
  if(a.state==='idle')say(a,'就位啦，活呢？')
 }else{
  if(live&&a.actual!=='idle'){
   notice(a.name+(a.actual==='wait'?' 正在等你拍板，处理完就能回沙发':' 还在工作中，要暂停请从快捷语与控制中点「送去休息一次」'));
   roster(a);a.land=clock;return
  }
  leaveDesk(a,clock);
  if(!live)a.actual='idle';
  destination(a,place);say(a,'歇一会儿。')
 }
 roster(a);a.land=clock;roamAt=clock+3
}
function roam(){
 const free=people.filter(a=>a.state==="idle"&&a.place>=3&&!a.walk&&clock-a.hit>3);
 const a=free.find(a=>a.place===3)||free[Math.floor(Math.random()*free.length)];
 if(!a||team.length>=4)return;
 const next=[6,4,3].filter(i=>!people.some(b=>b!==a&&b.place>=3&&(b.x-a.x)*(b.x-slots[i][0])<=0)&&!people.some(b=>b.place===i||b!==a&&Math.abs(slots[i][0]-b.x)<85&&Math.abs(slots[i][1]-b.y)<88)&&Math.abs(slots[i][0]-a.x)>56&&Math.abs(slots[i][0]-a.x)<220);
 if(next.length)destination(a,next[0],true)
}
function point(e){
 const r=home.getBoundingClientRect();return {x:(e.clientX-r.left)*390/r.width,y:(e.clientY-r.top)*H/r.height}
}
function roomPoint(e){
 const p=point(e);p.y=unproject(p.y);return p
}
function lift(){
 taps.cancel();
 const a=hold.a;hold.up=true;a.walk=false;
 say(a,a.line,1.8);play('tap');haptic('lift')
}
function anchor(p){
 return {x:clamp(p.x,62,328),y:clamp(p.y+35,143,487)}
}
function dropZone(p,a){
 return resolveDropZone(p,a,team,slots,people)
}
const world=$('world');
const taps=residentTaps(a=>{
 if(disposed||locked()||!people.includes(a))return;
 pick(a,true);play('tap');haptic('tap')
},a=>{
 if(!people.includes(a))return;
 if(summaryAgents.has(a.brand)){
  summaryAgents.delete(a.brand);say(a,lines[a.art][0])
 }else{
  summaryAgents.add(a.brand);a.summaryPulse=clock;
  if(speech?.a===a)speech=null
 }
 haptic('tap');save()
});
function capturePointer(el,id){
 if(id==null)return;
 try{if(!el.hasPointerCapture?.(id))el.setPointerCapture?.(id)}catch{/* pointer already released on iOS WebKit */}
}
world.onpointerdown=e=>{
 if(locked()||!e.isPrimary)return;
 const p=roomPoint(e);
 const dist=a=>Math.hypot(a.x-p.x,(a.cy-29-p.y)*.77);
 const a=people.slice().sort((a,b)=>dist(a)-dist(b))[0];
 if(!a||dist(a)>46*Math.max(1,actorScale()))return;
 capturePointer(world,e.pointerId);
 hold={a,id:e.pointerId,p,start:point(e),time:performance.now(),started:clock,up:false};e.preventDefault()
};
world.onpointermove=e=>{
 if(hold?.id!==e.pointerId)return;
 hold.p=roomPoint(e);
 if(!hold.up&&shouldLift(hold.start,point(e),hold.time,performance.now()))lift()
};
function finishHold(e,cancel){
 if(hold?.id!==e.pointerId)return;
 if(!cancel&&!hold.up&&shouldLift(hold.start,point(e),hold.time,performance.now()))lift();
 const {a,up}=hold;
 hold=null;
 if(up&&!cancel){
  const drop=dropZone(roomPoint(e),a);
  pick(a);
  assign(a,drop);a.vx*=.17;a.vy=25;
  play('bounce');haptic('drop')
 }else if(!cancel)taps.tap(a,e.timeStamp);
 else taps.cancel();
 syncNote()
}
world.onpointerup=e=>finishHold(e,false);
world.onlostpointercapture=world.onpointercancel=e=>finishHold(e,true);
const pull=$('pull');
const toys=roomToys({ctx,fx,ellipse,glow,star,item,splat,impact:catchToy,thump,reduced:()=>!!reducedMotion?.matches});
function thump(k,strength,buzz=true){
 if(buzz)haptic(strength>=.9?(k===3||k===6?'hit':'drop'):'tick');
 play('bounce',strength,k)
}
let lastCatch=-1;
function catchToy(a,k,pickup){
 a.hit=clock;a.kind=k;
 if(k>=6||pickup){a.extra=k;a.extraAt=clock}
 if([3,4,5].includes(k))a.treats.set(k,clock);
 say(a,pickup?'捡到宝啦！':['接住啦！','好厚一叠！','草莓夹心！','说好做蛋包饭的呢？','刚好醒醒神。','给你留一朵！','草莓分你。','红豆馅的！','起飞啦！','有灵感了！','芋泥双份！'][k]);
 if(clock-lastCatch>.08){thump(k,1,false);haptic('hit');lastCatch=clock}
}
// Freeze row membership for one pull. Rows and columns are selected independently.
function lanes(){
 const targets=messageTargets(people,team);
 if(!targets.length)return [];
 const sort=row=>row.slice().sort((a,b)=>minimal?a.cardX-b.cardX:a.x-b.x);
 if(!minimal&&team.length){
  return targets.length>3?[sort(targets.slice(3)),sort(targets.slice(0,3))]:[sort(targets)]
 }
 if(minimal){
  const rows=[];
  for(let i=0;i<people.length;i+=2){
   const row=people.slice(i,i+2).filter(a=>targets.includes(a));
   if(row.length)rows.unshift(row)
  }
  return rows
 }
 const rows=[];
 const idle=targets.sort((a,b)=>b.y-a.y);
 const near=idle.filter(a=>a.y>284).length;
 if(idle.length>3||rows.length<2&&near&&near<idle.length){
  const front=idle.splice(0,clamp(near,Math.max(1,idle.length-3),3));
  rows.push(sort(front))
 }
 if(idle.length)rows.push(sort(idle));
 return rows
}
function tension(e){
 const p=point(e),dy=p.y-aim.from.y;
 const dx=clamp(aim.from.x-p.x,-118,118);
 // Give shallow pulls a full near row. Deep pulls end above the system gesture area.
 const reach=clamp(H-layout.base-13-aim.from.y,30,68);
 const depth=clamp(dy/reach,0,1);
 const state=pullState(dx,dy,pouchHold.moved,aim.ready);
 pouchHold.moved=state.moved;aim.ready=state.armed;
 aim.p={x:195-dx,y:layout.pouch+depth*58};
 // Grab immediately. Use the spring only for release and recoil.
 rubber.x=aim.p.x;rubber.y=aim.p.y;rubber.vx=rubber.vy=0;
 if(aim.payload.type==='toy'){
  const notch=Math.floor(depth*5);
  if(aim.notch!=null&&aim.notch!==notch){play('pluck',1,notch);haptic('tick')}
  aim.notch=notch;
  aim.path=trajectory(aim.payload.kind,dx,depth,wild);
  return
 }
 const split=aim.rows.length===3?[.48,.75]:aim.rows.length===2?[.55]:[];
 let row=aim.row;
 while(row<split.length&&depth>split[row]+.025)row++;
 while(row>0&&depth<split[row-1]-.025)row--;
 const group=aim.rows[row];
 const cell=198/group.length;
 let col=clamp(Math.floor((dx+99)/cell),0,group.length-1);
 if(row===aim.row&&aim.col!=null&&Math.abs(dx+99-(aim.col+.5)*cell)<cell*.5+4)col=aim.col;
 aim.row=row;aim.col=col;
 const a=group[col],oldReady=aim.wasReady;aim.wasReady=aim.ready;
 if(oldReady!==aim.ready&&aim.a===a){if(aim.ready)haptic('tick');syncNote()}
 if(aim.a!==a){
  aim.a=a;play('pluck',1,row*3+col);haptic('tick');
  syncNote()
 }
}
function clearPouchHold(){pouchHold=null}
function cancelInteractions(){
 const changed=!!(aim||hold||pouchHold||fold);
 sleepDrag.cancel();taps.cancel();swipe=null;fold=null;
 clearPouchHold();
 if(aim){aim=null;home.classList.remove('aim');haptic('selectEnd')}
 hold=null;
 if(recording()||dictating.held())dictating.cancel();
 if(changed)syncNote()
}
$('unfold').onclick=cancelInteractions;
pull.onpointerdown=e=>{
 if(locked()||!e.isPrimary||e.button>0||composing||inKeyboard()||drawerOpen)return;
 const p=payload();
 if(!canLaunch(p))return;
 const rows=p.type==='toy'?null:lanes();
 if(rows&&!rows.length)return;
 e.preventDefault();capturePointer(pull,e.pointerId);
 pouchHold={id:e.pointerId,moved:false};
 if(p.type==='body'&&!fold)fold={at:performance.now(),text:p.text};
 aim={id:e.pointerId,payload:p,from:point(e),rows,row:0,ready:false};
 home.classList.add('aim');haptic('selectStart');tension(e);syncNote()
};
pull.onpointermove=e=>{if(aim?.id===e.pointerId)tension(e)};

// Payloads are fixed at pointer-down. An unbound prop has no message field.
function payload(){
 if(prop===PILLOW)return {type:'rest',kind:PILLOW};
 if(prop>=0)return bindings[prop]?{type:'quick',kind:prop,text:bindings[prop]}:{type:'toy',kind:prop};
 return {type:'body',kind:-1,text:draft.value}
}
function isMessage(p){return p.type==='body'||p.type==='quick'}
function canLaunch(p){return !isMessage(p)||(connected&&!busy()&&!!p.text.trim())}
function center(a){return minimal?[a.cardX,a.cardY]:[a.cx,roomY(a.cy)-40*actorScale()]}
let lastLaunch=-1;
function rebound(){
 lastLaunch=clock;loadedAt=clock;
 play('launch');haptic('launch');
 // Recenter the new round immediately. Only the band carries the impulse;
 // a fast second pull never starts out near the previous finger position.
 rubber.x=195;rubber.y=layout.pouch;
 rubber.vx=0;rubber.vy=reducedMotion?.matches?0:-305
}
function origin(){return {x:rubber.x,y:rubber.y-9}}
function launchToy(path){
 toys.launch(path,origin());rebound()
}
function shoot(a,p){
 if(p.type==='toy'||!a||a.sleeping||!canLaunch(p)||composing)return;
 if(!people.includes(a))roster(a);
 const [tx,ty]=center(a);
 const task=taskFor(a,p);
 if(isMessage(p)&&!task){notice('请先选择会话');return}
 if(live&&p.type==='rest'&&task?.pendingApproval){
  notice('该会话正在等待审批，请直接点允许或拒绝');return
 }
 if(live&&p.type==='rest'&&!task&&(a.actual!=='idle'||a.sentWork)){
  notice('请选择要暂停的会话');return
 }
 if(live&&(busy()||task&&!connected)){notice(connected?'正在等待确认':'电脑离线');return}
 if(isMessage(p)){pick(a);say(a,'飞过来啦！',.65)}
 if(p.type==='body'){
  fold=null;
  p.ticket=drafts.launch(p.text,revision);
  draft.value=''
 }else if(prop>=0&&draft.value.trim())parkDraft();
 // Demo and local rest actions may overlap. Never evict a live delivery.
 if(flights.length===16)hit(flights.shift());
 flights.push({a,payload:p,task,submit:submitFor(task),epoch,glide:glides(p),start:clock,...origin(),tx,ty,span:.42+Math.max(0,440-ty)*.0004});
 rebound();
 if(p.type==='quick'||p.type==='rest')load(-1);
 else syncNote()
}
function release(e,cancel){
 if(aim?.id!==e.pointerId)return;
 if(!cancel)tension(e);
 const shot=aim;
 const tap=!cancel&&!pouchHold.moved&&shot.payload.type==='body';
 if(!tap)fold=null;
 clearPouchHold();
 aim=null;home.classList.remove('aim');haptic('selectEnd');
 if(!cancel&&shot.ready){
  if(shot.path)launchToy(shot.path);
  else shoot(shot.a,shot.payload)
 }
 syncNote()
}
pull.onpointerup=e=>release(e,false);
pull.oncontextmenu=e=>e.preventDefault();
pull.addEventListener('touchstart',()=>{if(!nativeHaptics()&&people.length&&!locked())haptic('tap')},{passive:true,signal:listener.signal});
pull.addEventListener('touchend',()=>{if(!nativeHaptics()&&(aim?.ready||clock-lastLaunch<.12))haptic('launch')},{passive:true,signal:listener.signal});
pull.onlostpointercapture=pull.onpointercancel=e=>{release(e,true)};
window.addEventListener('pointerup',e=>{
 if(hold?.id===e.pointerId)finishHold(e,false);
 release(e,false)
},{signal:listener.signal});
window.addEventListener('pointercancel',e=>{
 if(hold?.id===e.pointerId)finishHold(e,true);
 release(e,true)
},{signal:listener.signal});
window.addEventListener('blur',cancelInteractions,{signal:listener.signal});
window.addEventListener('pagehide',cancelInteractions,{signal:listener.signal});
document.addEventListener('visibilitychange',()=>{if(document.hidden)cancelInteractions()},{signal:listener.signal});
pull.onclick=e=>{
 if(e.detail!==0||locked()||composing||inKeyboard()||drawerOpen)return;
 const p=payload();
 if(p.type==='toy'){launchToy(trajectory(p.kind,0,.5,wild));return}
 const targets=lanes().flat();
 if(selected&&targets.includes(selected))shoot(selected,p);
 else if(!selected&&targets.length===1)shoot(targets[0],p)
};
$('send').onclick=()=>{
 if(locked()||composing||!selected||drawerOpen)return;
 const p=payload();
 if(!canLaunch(p)||p.type==='toy')return;
 if(view!=='edit'&&inKeyboard())return;
 draft.blur();shoot(selected,p)
};
function rest(a){
 const working=a.actual!=='idle'||a.sentWork;
 if(a.seated&&people.includes(a)){
  // Make room on the sofa before the desk folds away.
  const sofa=[0,1].sort((i,j)=>Math.abs(slots[i][0]-a.x)-Math.abs(slots[j][0]-a.x));
  let seat=sofa.find(i=>!people.some(b=>b.place===i));
  if(seat==null){
   const occupants=sofa.map(i=>people.find(b=>b.place===i));
   const other=occupants.find(b=>b.state!=='nap')||occupants[0];
   seat=other.place;
   destination(other,vacant(other,235,322))
  }
  destination(a,seat)
 }
 leaveDesk(a,clock,true);
 if(!live)a.actual='idle';
 a.extra=PILLOW;a.extraAt=clock;
 roster();
 if(minimal)flash(a,working?'已暂停':'休息中',1000);
 else say(a,working?'好嘞，先歇会儿～':'好软呀…');
 play('rest');haptic('rest')
}
function hit({a,payload:p,task,submit,epoch:started,invalid}){
 if(live&&queued)snapshot(queued,true);
 if(invalid||started!==epoch||!order.includes(a.i)||a.sleeping){settleBody(p,false);notice('目标不可用，草稿已保留');syncNote();return}
 const k=p.kind;
 a.hit=clock;a.kind=k;
 if(p.type==='rest'){
  // Re-check the exact task after applying snapshots received during the flight.
  const active=live&&restTask(a);
  if(!live||(!active&&a.actual==='idle'&&!a.sentWork)){rest(a);return}
  if(!active||active.taskId!==task?.taskId){notice('工作会话已变化，请重新选择');syncNote();return}
  if(active.pendingApproval){notice('该会话正在等待审批，请直接点允许或拒绝');syncNote();return}
  void deliver(a,active,{type:'escape',kind:PILLOW},false);return
 }
 const current=a.tasks.find(t=>t.taskId===task?.taskId);
 if(!current){settleBody(p,false);notice('原目标已关闭，草稿已保留');syncNote();return}
 if(k>=6){a.extra=k;a.extraAt=clock}
 if([3,4,5].includes(k))a.treats.set(k,clock);
 if(live){
  play('tap');haptic('hit');void deliver(a,current,p,submit);return
 }
 sentToDesk(a,task.taskId,clock,submit);
 if(submit){report(a,'work');a.until=clock+14}
 roster(a);
 settleBody(p,true);
 syncNote();flash(a,'已发');say(a,submit?'收到，开工啦！':'填好啦！');play('delivered');haptic('hit')
}
function cardStatus(a){
 const b=a.card;
 b.dataset.status=a.state;b.dataset.seated=a.seated;b.dataset.completed=a.completedBadge;
 b.querySelector('.seat').textContent=!a.seated?'':a.completedBadge?'✓ 完工':
  a.state==='work'?'工作中':a.state==='wait'?'! 待拍板':dozing(a)?'zZ 待命':'已就位';
 const label=b.querySelector('small'),text=currentTask(a)?.activitySummary?.trim()||title(a);
 if(label.textContent!==text)label.textContent=text
}
function refreshStatus(){
 if(minimal)for(const a of people)if(a.card)cardStatus(a);
 for(const b of $('agents').querySelectorAll('button[data-agent]')){
  const a=online().find(v=>v.key===b.dataset.agent);if(a)b.dataset.status=a.state
 }
}
function rotate(){
 let changed=false;
 for(const i of order){
  const a=residents[i];
  if(!a.until||a.until>clock)continue;
  if(settleAgent(a,clock)){changed=true;continue}
  if(live)continue;
  // Only demo tasks receive simulated host events. A manually seated agent stays idle.
  if(a.i===0&&a.state==='work'&&a.until===12){
   report(a,'wait');a.until=clock+8
  }else report(a,'idle');
  changed=true
 }
 if(changed)roster()
}

function spring(o,key,vKey,target,k,d,dt){
 o[vKey]+=((target-o[key])*k-d*o[vKey])*dt;o[key]+=o[vKey]*dt
}
function details(a){
 const x=a.cx,y=a.cy,t=clock+a.i;
 if(a.state==='wait'){
  const u=x+28,v=y-60+sin(t*5)*2;
  ctx.save();ctx.translate(u,v);ctx.rotate(sin(t*7)*.23);
  box(ctx,-8,-10,16,20,7,'#ffda78','#98542d');font(ctx,14);ctx.fillStyle='#794229';ctx.fillText('!',0,0);ctx.restore()
 }else if(a.state==='nap'||dozing(a)){
  for(let i=0;i<3;i++){
   const p=(t*.47+i/3)%1;
   ctx.save();ctx.globalAlpha=sin(PI*p)*(a.seated?.62:1);font(ctx,10+5*p);
   ctx.strokeStyle='#fff5d9';ctx.lineWidth=2.5;ctx.fillStyle='#535793';
   const u=x+20+8*p,v=y-54-p*25;
   ctx.strokeText('z',u,v);ctx.fillText('z',u,v);ctx.restore()
  }
 }else if(a.state==='done'){
  const age=clock-a.finish;
  for(let i=0;i<13&&age<4.5;i++){
   const p=(age*.64+i/13)%1;
   const u=x+sin(i*12.5+i)*36,v=y-61-26*sin(PI*p)+p*35;
   ctx.save();ctx.translate(u,v);ctx.rotate(p*8+i);ctx.fillStyle=['#ffbd38','#ee7273','#5bab9e'][i%3];ctx.fillRect(-2,-2,4,6);ctx.restore()
  }
 }
 if(a.extra!=null&&clock-a.extraAt<9){
  const k=a.extra,age=clock-a.extraAt;
  let u=x+(a.seated?34:24),v=y-(a.seated?17:10);
  if(k===9){u=x-24;v=y-64+2*sin(t*3);glow(ctx,u,v,20,'#ffeb75c9')}
  if(k===8){u=x+sin(age*4)*25;v=y-69+cos(age*4)*5}
  if(k===PILLOW){
   if(a.state==='nap')item(ctx,k,x-4,y-19+sin(t*1.8),32+7*Math.exp(-age*5),-.18);
   return
  }
  item(ctx,k,u,v,22+5*Math.exp(-age*3),k===8?sin(age*4)*.45:0)
 }
}

function physics(dt){
 clock+=dt;
 if(queued&&!locked()){const s=queued;queued=null;snapshot(s)}
 if(hold&&!hold.up&&performance.now()-hold.time>170)lift();
 for(let i=0;i<flights.length;){
  const f=flights[i];
  if(!reducedMotion?.matches&&clock-f.start<f.span){i++;continue}
  flights.splice(i,1);hit(f)
 }
 if(!locked()&&!flights.length)rotate();
 if(people.length&&!locked()&&!drawerOpen&&!flights.length&&$('shade').hidden&&$('veil').hidden){
  chatter();
  if(!minimal&&clock>=roamAt){roam();roamAt=clock+5.3}

 }
 for(const a of people){
  const held=hold?.up&&hold.a===a,watching=aim?.a||flights.length;
  if(minimal&&a.dozing!==dozing(a)){a.dozing=dozing(a);cardStatus(a)}
  for(const [k,time] of a.treats)if(clock-time>=12)a.treats.delete(k);
  const folding=a.state==='nap'&&a.desk>.25;
  const dest=held?anchor(hold.p):folding?{x:a.x,y:a.y}:{x:a.tx,y:a.ty};
  const age=clock-a.hit;
  if(age<.052)continue;
  if(a.walk&&!held){
   if(!watching&&!hold&&!minimal){
    const len=Math.hypot(a.tx-a.x,a.ty-a.y);
    const step=Math.min(len,dt*46);
    if(len<.2){a.walk=false;a.x=a.tx;a.y=a.ty}
    else{a.x+=(a.tx-a.x)*step/len;a.y+=(a.ty-a.y)*step/len;a.steps+=step}
   }
  }else{
   const speed=held?720:a.state==='nap'?80:age<.5?155:135;
   spring(a,'x','vx',dest.x,speed,held?46:20,dt);
   spring(a,'y','vy',dest.y,held?740:a.state==='nap'?80:155,held?46:19,dt)
  }
  spring(a,'angle','spin',held?clamp(a.vx*.001,-.48,.48):0,127,held?12:17,dt);
  a.desk+=((a.seated&&!held?1:0)-a.desk)*(1-Math.exp(-dt*8))
 }
 const s=actorScale();
 toys.step(dt,safeTop,layout.roomFloor,toys.active?people.map(a=>({
  actor:a,x:a.cx,feet:roomY(a.y)+(a.cy-a.y)*s,w:a.size*.34*s+7,h:a.size*.88*s
 })):null,H);
 if(reducedMotion?.matches){
  rubber.x=aim?aim.p.x:195;rubber.y=aim?aim.p.y:layout.pouch;
  rubber.vx=rubber.vy=0
 }else{
  spring(rubber,'x','vx',aim?aim.p.x:195,aim?940:520,aim?49:15,dt);
  spring(rubber,'y','vy',aim?aim.p.y:layout.pouch,aim?940:610,aim?49:13,dt)
 }
 const phase=transcribing||recording()&&!dictating.held()?'transcribing':dictating.cancelling()?'cancelling':dictating.held()?'listening':'idle';
 if(phase!==voiceFx.phase){
  home.dataset.voice=phase;
  const end=voiceAutoSend?'松手发送':'松手完成';
  $('voice').querySelector('span').textContent=phase==='idle'?'按住说话':phase==='listening'?end:phase==='cancelling'?'滑回继续':'录音结束';
  $('live').textContent=phase==='transcribing'?transcriptLabel():phase==='cancelling'?'松手取消':
   phase==='listening'?'正在收音，上滑取消，'+end:''
 }
 voiceFx.step(dt,phase,!!reducedMotion?.matches,phase==='idle'&&(view!=='idle'||drawerOpen||clock-lastLaunch<.02))
}

function ellipse(c,x,y,w,h,color){
 c.beginPath();c.ellipse(x,y,w,h,0,0,tau);c.fillStyle=color;c.fill()
}
function glow(c,x,y,r,color){
 const g=c.createRadialGradient(x,y,0,x,y,r);g.addColorStop(0,color);g.addColorStop(1,'transparent');ellipse(c,x,y,r,r,g)
}
function box(c,x,y,w,h,r,fill,line){
 c.beginPath();c.roundRect(x,y,w,h,r);c.fillStyle=fill;c.fill();
 if(line){c.strokeStyle=line;c.lineWidth=1;c.stroke()}
}
function font(c,size){
 c.font='700 '+size+'px "PingFang SC",system-ui,sans-serif';c.textAlign='center';c.textBaseline='middle'
}
function pill(c,x,y,text,fill,ink,size=11,h=19){
 c.save();font(c,size);
 while(text.length>1&&c.measureText(text).width>72)text=text.slice(0,-2)+'…';
 const w=c.measureText(text).width+16;
 x=clamp(x,6+w/2,384-w/2);
 c.shadowColor='#522d2442';c.shadowBlur=5;c.shadowOffsetY=3;
 box(c,x-w/2,y-h/2,w,h,h/2,fill,'#9b67374d');
 c.shadowColor='transparent';c.fillStyle=ink;c.fillText(text,x,y+.6);
 c.restore()
}
function item(c,k,x,y,s,rot=0){
 c.save();c.translate(x,y);c.rotate(rot);
 const sheet=k<6?goods:surprise,alpha=opacity(sheet);
 if(alpha<1){
  c.save();c.globalAlpha*=1-alpha;
  ellipse(c,0,0,s*.45,s*.45,'#fff6d8');font(c,Math.max(10,s*.36));
  c.fillStyle='#704126';c.fillText(props[k][0],0,0);c.restore()
 }
 if(alpha){
  c.globalAlpha*=alpha;
  c.drawImage(sheet,224*(k%3),224*Math.floor(k%6/3),224,224,-s/2,-s/2,s,s)
 }
 c.restore()
}
function star(c,x,y,r,color){
 c.save();c.translate(x,y);c.beginPath();
 for(let n=0;n<8;n++){const a=n*PI/4,l=n%2?r*.33:r;c.lineTo(cos(a)*l,sin(a)*l*1.2)}
 c.closePath();c.fillStyle=color;c.fill();c.restore()
}
function ground(x,y,w,h,strength){
 ctx.save();ctx.translate(x,y);ctx.scale(w,h);
 const g=ctx.createRadialGradient(0,0,0,0,0,1);g.addColorStop(0,'rgba(91,45,29,'+strength+')');g.addColorStop(1,'#59281600');
 ellipse(ctx,0,0,1,1,g);ctx.restore()
}
function splat(x,y,s){
 ctx.save();ctx.translate(x,y);ctx.scale(s,s);
 for(const [u,v,r] of [[-7,0,7],[7,0,6],[3,3,7],[-3,-3,8],[15,6,2],[-14,-7,1.7]])ellipse(ctx,u,v,r,r*.8,'#fffef1');
 ellipse(ctx,0,0,6,5,'#eb9224');ellipse(ctx,0,-1,5.8,4.6,'#ffc731');ellipse(ctx,-1,-3,2,1,'white');ctx.restore()
}
// Left/right fingertip centers and contact height in the 224px pose atlas.
const wrists=[[88,136,158],[103,153,153],[91,132,149],[75,112,153],[110,150,160],[85,139,158],
 [91,135,152],[92,132,148],[91,134,144],[91,135,155],[91,132,152],[90,134,157]];
function drawDesk(a){
 const {x,y}=a,t=a.desk*opacity(desk);if(t<.015)return;
 const typing=a.seated&&a.state==='work';
 const dx=clamp(x+(a.tx<x?1:-1)*28*(1-t),55,335);
 const [left,right,height]=wrists[a.art],scale=a.size/224;
 const mid=((left+right)/2-112)*scale;
 const contact=a.cy+(height-224)*scale;
 const top=y-29+9*(1-t);
 ground(dx,top+47,58,9,t*.42);
 ctx.save();ctx.globalAlpha*=t;ctx.translate(dx,top);ctx.scale(.7+.3*t,.7+.3*t);
 ctx.drawImage(desk,-54.5,0,109,48);
 ctx.translate(mid,0);
 // The keyboard extends back towards the typist. The display faces her.
 box(ctx,-23,1,46,17,3,'#ece9df','#946d50');
 box(ctx,-21,2,42,12,2,'#697c83');
 for(let j=0;j<3;j++)for(let i=0;i<10;i++){
  box(ctx,-20+i*4,3+j*3.6,3.2,2.5,.5,typing&&(a.pose===11&&i===3||a.pose===12&&i===6)&&j===1?'#ffd46e':'#c8dddc')
 }
 if(typing&&[2,11,12].includes(a.pose)&&t>.9){
  // Only the hands and cuffs overlap the keys. Keep the feet and dress behind the tabletop.
  for(const center of [left,right]){
   ctx.save();const u=(center-112)*scale-mid;
   ellipse(ctx,u,5,6.2,1.6,'#3e2b2040');
   ctx.beginPath();ctx.ellipse(u,contact-top-.9,6.6,5.6,0,0,tau);ctx.clip();
   ctx.translate(-mid,contact-top+(224-height)*scale);
   ink(a,a.pose,a.size,1);ctx.restore()
  }
 }
 const colors=[['#b6e1dc','#6eb5ac'],['#ffd1cb','#df888f'],['#cad9fa','#849fd5']][pad];
 const shade=ctx.createLinearGradient(0,9,0,29);shade.addColorStop(0,colors[0]);shade.addColorStop(1,colors[1]);
 box(ctx,-22,10,44,21,3,'#fff6df','#816248');
 box(ctx,-20.5,11.5,41,17.5,2,typing?shade:'#46515e');
 box(ctx,-23,29,46,3,1.4,'#fff2cc','#ac835d');
 star(ctx,0,20,5,typing?'#fffbea':'#6d7987');
 if(typing)glow(ctx,0,3,26,dark?'#76e6f578':'#bdfbff68');
 ctx.translate(-mid,0);
 if(a.treats.has(4))item(ctx,4,-36,5,25);
 if(a.treats.has(5))item(ctx,5,35,7,21);
 if(a.treats.has(3))splat(34,20,.62);
 if(a.completedBadge){
  pill(ctx,30,22,'✓ 完工','#ffdb71','#764008',9,16);
  star(ctx,46,14,4,'#fff6b8')
 }else if(!typing&&!dozing(a)&&a.state==='idle'&&!a.treats.has(5)&&!a.treats.has(3)){
  // Show a warm mug on the desk when seated but relaxing/slacking off.
  box(ctx,29,12,11,11,3,'#fff7e8','#8d6145');
  ctx.strokeStyle='#8d6145';ctx.lineWidth=1.5;
  ctx.beginPath();ctx.arc(40.5,17.5,3,-PI/2,PI/2);ctx.stroke();
  for(let j=0;j<2;j++){
   const sp=(clock*.75+a.i*.4+j*.5)%1;
   ellipse(ctx,33+j*3.5+sin(sp*5)*1.5,9-sp*9,1.2+.6*sp,1.7+.7*sp,'rgba(255,252,242,'+(.72*(1-sp))+')')
  }
 }
 ctx.restore()
}

// Blend premultiplied sprite pixels before compositing them onto the room.
const tile=document.createElement('canvas');tile.width=tile.height=224;
const blend=tile.getContext('2d');
function ink(a,n,s,alpha){
 if(alpha<.01)return;
 const sheet=n>=9?a.motion:a.sprite;const cell=n%9;
 if(!sheet?.complete||!sheet.naturalWidth)return;
 if(alpha===1){
  ctx.drawImage(sheet,(cell%3)*224,Math.floor(cell/3)*224,224,224,-s/2,-s,s,s)
 }else{
  blend.globalAlpha=alpha;
  blend.drawImage(sheet,(cell%3)*224,Math.floor(cell/3)*224,224,224,0,0,224,224)
 }
}
function drawBody(a,held){
 const incoming=aim?.a===a?aim:flights.findLast(f=>f.a===a);
 const age=clock-a.hit,landing=clock-a.land,focus=!!incoming;
 const alert=focus||age<1.08,k=incoming?.payload.kind??a.kind;
 const watching=aim?.a||flights.length;
 const work=a.seated&&a.state==='work',walk=a.walk&&!held&&!watching,snooze=dozing(a);
 const sip=a.state==='idle'&&!snooze&&!walk&&!watching&&((!a.seated&&a.place<2)||(a.seated?(clock+a.i*1.3)%8<5.2:(clock+a.i*1.3)%9<3.4));
 const time=clock+a.i*1.34,breath=sin(time*2.55),stride=a.steps/34;
 const s=held?87:a.seated?85:a.place<2?74:76;
 const settle=landing-.22;
 const bounce=settle>0&&settle<.62?Math.sin(settle*22)*Math.exp(-settle*6)*8:0;
 const lift=walk?2.4*(1-cos(stride*tau*2))/2:held?2*sin(time*6.4):a.state==='done'?Math.max(0,sin(time*6))*6:breath*(work?.42:1.25);
 const dodge=!voiceFx.reduced&&alert&&k===3?(a.x>195?-1:1)*(focus?7:5*Math.exp(-age*4)):0;
 const shake=!voiceFx.reduced&&k!==PILLOW&&age<.3?Math.exp(-age*11)*sin(age*61)*6:0;
 const posture=snooze?9:work&&!held&&!alert&&!watching?(155-wrists[a.art][2])*s/224:0;
 const x=clamp(a.x+dodge+shake,45,345),y=clamp(a.y-lift-bounce+posture+(a.place>=0&&a.place<2&&decor===2?15:0),132,494);
 const nod=held?0:snooze?.21+.025*sin(time*1.8):a.state==='nap'?.12+.035*sin(time*1.8):a.state==='wait'?.062*sin(time*5):work?sin(time*5.5)*.009:a.seated&&a.state==='idle'?sin(time*1.9)*.042:0;
 a.cx=x;a.cy=y;a.size=s;
 ctx.save();const theta=clamp(a.angle,-.5,.5)+nod+(walk?.034*sin(tau*stride):0);
 const extent=s*(.5*Math.cos(theta)+.68*Math.abs(sin(theta)));
 ctx.translate(clamp(x,extent+1,389-extent),y-s*.68);ctx.rotate(theta);
 ctx.translate(0,s*.68);
 if(walk&&a.turn)ctx.scale(-1,1);
 const alpha=Math.min(opacity(a.sprite),opacity(a.motion));
 if(!alpha){
  const side=52;box(ctx,-28,-63,56,56,16,'#fff7dc','#ad805c');
  ctx.beginPath();ctx.roundRect(-26,-61,side,side,14);ctx.clip();if(a.mark.complete&&a.mark.naturalWidth)ctx.drawImage(a.mark,-26,-61,side,side)
 }else{
  ctx.globalAlpha*=alpha;
  let n=0;
  if(held)n=clock-hold.started<.36?6:13+Math.floor((clock-hold.started)*4.6)%2;
  else if(snooze)n=10;
  else if(alert&&k>=2&&!focus)n=k===3?7:k===PILLOW?10:8;
  else if(!watching&&a.state==='nap')n=10;
  else if(!watching&&a.state==='wait')n=8;
  else if(!watching&&a.state==='done')n=8;
  else if(watching)n=0;
  else if(walk)n=[3,4,5,4][Math.floor(stride*4)%4];
  else if(work)n=[11,2,12,2][Math.floor(time*9)%4];
  else if(sip)n=1;
  else if(time%3.85<.13)n=10;
  if(a.pose!==n){
   a.previous=a.pose;a.pose=n;a.changed=clock
  }
  const mix=clamp((clock-a.changed)/(walk?.028:held?.046:.068),0,1);
  if(mix>.99||a.previous==null)ink(a,n,s,1);
  else if(mix<.01)ink(a,a.previous,s,1);
  else{
   blend.clearRect(0,0,224,224);blend.globalCompositeOperation='lighter';
   ink(a,a.previous,s,1-mix);ink(a,n,s,mix);
   ctx.drawImage(tile,-s/2,-s,s,s)
  }
  if(held){
   ctx.strokeStyle='#fff1b9';ctx.lineWidth=2.4;ctx.lineCap='round';
   for(let j=0;j<2;j++){
    ctx.beginPath();ctx.moveTo(-35+j*69,-68);ctx.lineTo(-41+j*81,-75+3*j);ctx.stroke()
   }
  }
 }
 ctx.restore();
 if(work&&!held)glow(ctx,x,y-20,dark?46:30,dark?'#9feeff4a':'#fffad425');
 if(sip&&!held)for(let i=0;i<3;i++){
  const p=(time*.64+i/3)%1;
  ellipse(ctx,x+sin(p*5)*3,y-26-p*17,1+p,2+p,'rgba(255,255,246,'+(.74*(1-p))+')')
 }
 if(!a.seated){
  if(a.treats.has(5))item(ctx,5,x+18,y-58,18);
  if(a.treats.has(4))item(ctx,4,x+22,y-9,24)
 }
 if(a.treats.has(3)&&(!a.seated||age<1.1))splat(x+10,y-54,age<.45?1.1:.65);
 if(!voiceFx.reduced&&age<.58){
  const p=age/.58;ctx.save();ctx.globalAlpha=1-p;
  for(let j=0;j<9;j++){
   const theta=j*tau/9,r=18+38*Math.sqrt(p);
   star(ctx,x+r*cos(theta),y-42+r*sin(theta)+p*p*24,5*(1-p),j%2?'#fff6bb':'#f89451')
  }ctx.restore()
 }
}
function bubble(){
 if(!speech||clock>speech.until||!people.includes(speech.a)||summaryAgents.has(speech.a.brand)||recording()||drawerOpen)return;
 const {a,start,until}=speech;
 const msg=speech.msg;
 ctx.save();font(ctx,12);
 const w=ctx.measureText(msg).width+24,h=29;
 let x=clamp(a.cx,9+w/2,381-w/2),y=clamp(roomY(a.cy)-actorScale()*a.size-18,72+safeTop,layout.overlayTop-41);
 // Prefer the empty stretch across the rug to covering a nameplate.
 const obstacles=people.filter(b=>b!==a).map(b=>[b.cx,roomY(b.cy)-actorScale()*b.size+4,roomY(b.cy)+actorScale()*(b.seated?45:17)]);
 for(const b of people)if(summaryAgents.has(b.brand)){
  const by=roomY(b.y)-actorScale()*b.size;
  obstacles.push([b.x,by-54,by])
 }
 const cost=(xx,yy)=>obstacles.reduce((acc,[u,v,z])=>{
  const half=z-v===54?80:39;
  const dx=Math.max(0,Math.min(xx+w/2,u+half)-Math.max(xx-w/2,u-half));
  return acc+dx*Math.max(0,Math.min(yy+15,z)-Math.max(yy-15,v))
 },0);
 let best=cost(x,y);
 if(best>0){
  const preferred=x,top=y;
  for(const dy of [0,5,-5])for(const dx of [0,14,-14,24,-24]){
   const xx=clamp(preferred+dx,9+w/2,381-w/2),yy=clamp(top+dy,72+safeTop,layout.overlayTop-41);
   const score=cost(xx,yy)+Math.abs(dx)+2*Math.abs(dy);
   if(score<best){best=score;x=xx;y=yy}
  }
 }
 if(cost(x,y)>90){ctx.restore();return}
 ctx.globalAlpha=clamp(Math.min((clock-start)*9,(until-clock)*6),0,1);
 ctx.shadowColor='#72381944';ctx.shadowBlur=7;ctx.shadowOffsetY=4;
 box(ctx,x-w/2,y-h/2,w,h,13,'#fffaf0','#bd8b63');
 ctx.shadowColor='transparent';ctx.fillStyle='#fffaf0';
 const tip=clamp(a.cx,x-w/2+15,x+w/2-15);
 ctx.beginPath();ctx.moveTo(tip-6,y+13);ctx.lineTo(tip,y+20);ctx.lineTo(tip+5,y+13);ctx.fill();
 ctx.fillStyle='#553728';ctx.fillText(msg,x,y+.5);ctx.restore()
}
// Keep physics in room coordinates. Project each actor uniformly so short screens never squash a sprite.
function actorScale(){
 return residentScale(layout.roomScale,size)
}
function projectActor(a){
 const s=actorScale();
 ctx.translate(a.x,roomY(a.y));ctx.scale(s,s);ctx.translate(-a.x,-a.y)
}
function room(){
 ctx.clearRect(0,0,390,H);
 toys.residue(safeTop,layout.roomFloor);
 if(!reducedMotion?.matches)for(let i=1;i<=18;i++){
  const p=(i*.324+clock*.047)%1;
  ellipse(ctx,(i*87+sin(p*8+i)*10)%390,roomY(80+270*p),1.2,1.2,'rgba(255,245,185,'+(.65*sin(PI*p))+')')
 }

 const held=hold?.up?hold.a:null;
 const ordered=people.slice().sort((a,b)=>a.y-b.y);
 if(held){
  const zone=dropZone(hold.p,held);
  for(const [x,y,w,h,on,caption] of [[117,205,95,27,zone>=0,'回沙发'],[195,428,164,72,zone<0,'上桌待命']]){
   ctx.save();ctx.translate(0,layout.roomOffset);ctx.scale(1,layout.roomScale);ctx.beginPath();ctx.ellipse(x,y,w,h,0,0,tau);
   ctx.fillStyle=on?'#fff2a05c':'#ffffff26';ctx.fill();
   ctx.strokeStyle=on?'#f88a41':'#fff7cc';ctx.lineWidth=2;ctx.setLineDash([6,5]);ctx.stroke();ctx.restore();
   pill(ctx,x,roomY(y+h+10),caption,on?'#e4713f':'#6d4a37eb','#fffbe9')
  }
 }
 for(const a of ordered){
  if(a===held)continue;
  ctx.save();
  const appear=clamp((clock-a.entered)/.3,0,1);
  projectActor(a);ctx.globalAlpha=appear;ctx.translate(0,10*(1-appear)**2);
  ground(a.x,a.y-1+(a.place>=0&&a.place<2&&decor===2?15:0),37,9,.45);drawBody(a,false);drawDesk(a);details(a);ctx.restore()
 }

 for(const a of ordered){
  if(a===held)continue;
  const active=a===selected;
  pill(ctx,a.cx,roomY(a.y)+actorScale()*((a.place>=0&&a.place<2&&decor===2?15:0)+(a.seated?35:9)),a.name,active?'#398575':'#fff9ebf5',active?'white':'#503928',10.5,17)
 }
 if(held){
  const d=clamp((hold.p.y-held.y+88)/90,.2,1);
  ctx.save();projectActor(held);ground(held.x,clamp(held.y+25,186,507),30-14*d,9-4*d,.37-.15*d);drawBody(held,true);ctx.restore()
 }
 bubble()
}
function plane(x,y,angle,s){
 fx.save();fx.translate(x,y);fx.rotate(angle);fx.scale(s,s);
 fx.shadowColor='#23394244';fx.shadowBlur=5;fx.shadowOffsetY=4;
 fx.beginPath();fx.moveTo(22,0);fx.lineTo(-16,15);fx.lineTo(-10,0);fx.lineTo(-16,-15);fx.closePath();
 fx.fillStyle=minimal?(dark?'#8ce3d5':'#117768'):'#fff9e9';fx.fill();
 fx.strokeStyle=minimal?'#ffffff8a':'#b69e7e';fx.lineWidth=1;fx.stroke();
 fx.shadowColor='transparent';fx.beginPath();fx.moveTo(21,0);fx.lineTo(-15,14);fx.lineTo(-10,0);
 fx.fillStyle=minimal?(dark?'#3eaf9d':'#10534f'):'#e0cfb5';fx.fill();
 fx.beginPath();fx.moveTo(18,0);fx.lineTo(-10,0);fx.lineTo(-12,6);
 fx.fillStyle=minimal?'#b2f5ed':'#a88e74';fx.fill();fx.restore()
}
function pathAt(f,p){
 const u=1-p,side=f.tx>=195?1:-1;
 if(!f.glide)return [lerp(f.x,f.tx,p),lerp(f.y,f.ty,p)-65*sin(PI*p)];
 // A shallow bank near the receiver. The last control point turns the nose inward.
 return [u**3*f.x+3*u*u*p*lerp(f.x,f.tx,.58)+3*u*p*p*(f.tx-side*57)+p**3*f.tx,
  u**3*f.y+3*u*u*p*(lerp(f.y,f.ty,.53)-32)+3*u*p*p*(f.ty-35)+p**3*f.ty]
}
function tangent(f,p){
 const a=pathAt(f,p-.001),b=pathAt(f,p+.001);
 return Math.atan2(b[1]-a[1],b[0]-a[0])
}
function glides(p){return p.type==='body'?!ball:minimal}
function moonColor(){return dark?'#d3bcff':'#9571dc'}
function crescent(x,y,s,tilt){
 fx.save();fx.translate(x,y);fx.scale(s,s);fx.rotate(tilt);
 fx.shadowColor='#b196ff';fx.shadowBlur=11;
 fx.fillStyle=dark?'#ffedbf':'#9471d0';
 fx.beginPath();fx.moveTo(-3,-16);
 fx.bezierCurveTo(-22,-12,-18,17,1,16);
 fx.quadraticCurveTo(13,16,16,3);
 fx.bezierCurveTo(5,10,-9,-4,-3,-16);fx.fill();
 star(fx,8,-8,4.6,dark?'#fdf8ff':'#c8a0ff');fx.restore()
}
function paintFlight(f){
 const p=clamp((clock-f.start)/f.span,0,1),[x,y]=pathAt(f,p);
 const angle=tangent(f,p),s=1-.49*p**4;
 if(f.payload.type==='rest'){
  fx.save();fx.lineCap='round';fx.shadowBlur=8;fx.shadowColor=moonColor();
  for(let j=0;j<16;j++){
   fx.globalAlpha=(1-j/16)*.85;fx.lineWidth=4-j*.2;fx.strokeStyle=moonColor();
   fx.beginPath();fx.moveTo(...pathAt(f,Math.max(0,p-j*.014)));
   fx.lineTo(...pathAt(f,Math.max(0,p-(j+1)*.014)));fx.stroke()
  }
  fx.restore();
  if(minimal)crescent(x,y,s,.36*sin(PI*p));
  else item(fx,PILLOW,x,y,39*s,.55*sin(tau*p));
  return
 }
 if(f.glide){
  for(const wing of [-1,1]){
   fx.save();fx.lineWidth=1.45;fx.lineCap='round';
   fx.shadowBlur=5;fx.shadowColor='#6dd7d5';
   for(let i=0;i<15;i++){
    const q=Math.max(0,p-i*.012),[u,v]=pathAt(f,q),t=tangent(f,q);
    const l=14*(1-.49*q**4);
    const X=u-l*(cos(t)+wing*sin(t)),Y=v+l*(wing*cos(t)-sin(t));
    if(i){fx.lineTo(X,Y);fx.strokeStyle='rgba(255,255,255,'+(.94-i*.06)+')';fx.stroke()}
    fx.beginPath();fx.moveTo(X,Y)
   }
   fx.restore()
  }
 }else if(!minimal)ellipse(fx,x,y+55*sin(PI*p)+12,10,4,'#592f1a37');
 if(f.payload.type==='quick'){
  for(let j=1;j<=9;j++){
   const [u,v]=pathAt(f,Math.max(0,p-j*.021));
   star(fx,u+sin(j*5)*7,v,4-j*.38,j%2?'#fff9bb':'#86f5d2')
  }
 }
 if(f.glide)plane(x,y,angle,s);
 else item(fx,Math.max(0,f.payload.kind),x,y,36*s,tau*p)
}
function elastic(){
 fx.clearRect(0,0,390,H);
 // Projectiles pass behind the sling. Keep the entire recording area clear
 // through the closing animation too, even with full-screen ricochets.
 if(toys.active||flights.length){
  fx.save();
  if(voiceFx.open||voiceFx.phase!=='idle'){
   fx.beginPath();fx.rect(0,0,390,layout.overlayTop);fx.clip()
  }
  if(!minimal)toys.paintShot(layout.roomFloor);
  if(!voiceFx.reduced)for(const f of flights)paintFlight(f);
  fx.restore()
 }
 if(minimal&&!voiceFx.reduced)for(const a of people){
  if(a.state==='done'){
   for(let i=0;i<12;i++){
    const p=((clock-a.finish)*.63+i/12)%1;
    fx.save();fx.translate(a.cardX+sin(7*i)*62,a.cardY-15-40*sin(PI*p)+p*39);
    fx.rotate(8*p+i);fx.fillStyle=['#e8b044','#ef8585','#5bab9e'][i%3];fx.fillRect(-2,-2,4,6);fx.restore()
   }
  }
  const p=(clock-a.ripple)/.65;
  if(p>=0&&p<1){
   fx.save();fx.globalAlpha=1-p;fx.strokeStyle=a.kind===PILLOW?moonColor():dark?'#88f2dd':'#18a786';fx.lineWidth=2;
   fx.beginPath();fx.arc(a.cardX,a.cardY,22+45*p,0,tau);fx.stroke();fx.restore()
  }
 }
 if($('sling').hidden||drawerOpen)return;
 const {x,y}=rubber,p=aim?.payload||payload();
 const baseline=layout.pouch-6;
 const band=(offset,width,color)=>{
  fx.beginPath();fx.moveTo(45,baseline+offset);
  fx.quadraticCurveTo((45+x)/2,lerp(baseline,y,.5)+offset+3,x-15,y+offset);
  fx.quadraticCurveTo(x,y+offset+1,x+15,y+offset);
  fx.quadraticCurveTo((345+x)/2,lerp(baseline,y,.5)+offset+3,345,baseline+offset);
  fx.lineWidth=width;fx.strokeStyle=color;fx.lineCap='round';fx.stroke()
 };
 fx.save();
 band(4,8,'#67362337');band(1,7,'#913d22');band(0,5,'#fa783e');band(-1.5,1.6,'#ffcc76');
 for(const u of [45,345]){
  ellipse(fx,u,baseline+3,12,12,'#794a31');ellipse(fx,u,baseline,12,12,'#ffcf7d');
  ellipse(fx,u,baseline,9,9,'#c58545');ellipse(fx,u,baseline+1,7,7,'#fff1b7');ellipse(fx,u,baseline,4,4,'#c8753b')
 }
 const sway=voiceFx.reduced?0:sin(clock*2.4);
 let angle=-1.34+sway*.05;
 if(aim?.path){
  if(aim.ready)toys.guide(aim.path,safeTop,layout.roomFloor,H,origin())
 }else if(aim?.ready){
  const [tx,ty]=center(aim.a);
  const color=p.type==='rest'?moonColor():minimal?'#cf7320':'#fff2a9';
  const f={tx,ty,x,y:y-10,glide:glides(p)};
  angle=tangent(f,0);
  for(const outline of [true,false]){
   fx.lineWidth=outline?6:3;fx.strokeStyle=outline?'#643413be':color;
   if(minimal&&aim.a?.card){
    const {offsetWidth:w,offsetHeight:h}=aim.a.card;
    fx.beginPath();fx.roundRect(tx-w/2-3,ty-h/2-3,w+6,h+6,24);fx.stroke()
   }else{
    const radius=42*actorScale()+sway;
    for(let i=0;i<4;i++){
     const start=i*PI/2+(voiceFx.reduced?0:clock*.34);
     fx.beginPath();fx.arc(tx,ty,radius,start+.14,start+1.43);fx.stroke();
     const theta=i*PI/2;
     fx.beginPath();fx.moveTo(tx+cos(theta)*(radius-5),ty+sin(theta)*(radius-5));
     fx.lineTo(tx+cos(theta)*(radius+5),ty+sin(theta)*(radius+5));fx.stroke()
    }
   }
   const r=outline?3.5:2.2;
   for(let i=1;i<19;i++){
    const [u,v]=pathAt(f,(i+(voiceFx.reduced?0:clock*2%1))/20);
    if(Math.hypot(u-tx,v-ty)<43||minimal&&Math.abs(u-tx)<88&&Math.abs(v-ty)<aim.a.card.offsetHeight/2+5)continue;
    ellipse(fx,u,v,r,r,fx.strokeStyle)
   }
  }
  font(fx,16);fx.fillStyle=dark?'#ffe0ab':'#6c4125';fx.fillText('松手发射',x>195?86:304,baseline+60)
 }
 const ghost=p.type==='body'&&!fold;
 if(ghost){
  fx.lineWidth=1.5;fx.strokeStyle='#ae8158';fx.setLineDash([4,3]);
  ellipse(fx,x,y-6,30,30,'#fffbedda');fx.stroke();fx.setLineDash([])
 }
 let reveal=1;
 if(fold){
  const frame=foldFrame(performance.now()-fold.at,{x:195,y:layout.top+34},{x,y:y-8},ball,voiceFx.reduced);
  drawFold(fx,frame,fold.text,ball);
  reveal=frame.reveal
 }
 fx.globalAlpha=ghost?.58:reveal;
 const scale=ghost?.92:1.18;
 if(minimal&&p.type==='rest')crescent(x,y-9+sway,1,(x-195)*.003);
 else if(glides(p))plane(x,y-9+(aim?0:sway),angle,scale);
 else item(fx,Math.max(0,p.kind),x,y-10,ghost?36:47,(x-195)*.004);
 fx.globalAlpha=1;
 box(fx,x-20,y-7,40,17,7,'#dd9958','#8e512f');
 fx.lineWidth=1.2;fx.strokeStyle='#fff1bc';fx.setLineDash([2,3]);
 for(const d of [-3,5]){fx.beginPath();fx.moveTo(x-16,y+d);fx.lineTo(x+16,y+d);fx.stroke()}
 fx.restore()
}
watchSafeArea($('safeProbe'),resize,listener.signal);
// The summary can wrap after a font or content change without a viewport resize.
if(typeof ResizeObserver==='function'){
 const approvalObserver=new ResizeObserver(resize);
 approvalObserver.observe($('approval'));
 listener.signal.addEventListener('abort',()=>approvalObserver.disconnect(),{once:true})
}
if(!saved.trayVersion&&saved.tray)save();
$('connect').hidden=live||!exit;
$('connect').onclick=exit;
roster();applyStyle();device();
 if(live)link=start({
  snapshot,notice,status(on,name,short,nextTransport){
   if(connected&&!on){epoch++;queued=null;canManageDevices=null;managedDevices=null}
   connected=on;host=name;code=short;transportMode=nextTransport||'';device()
  }
 });
let last=0,carry=0,consecutiveFrameErrors=0;
function tick(now){
 if(disposed)return;
 frame=requestAnimationFrame(tick);
 if(!Number.isFinite(now))return;
 const delta=last?Math.max(0,Math.min(.05,(now-last)/1000)):1/60;
 last=now;carry+=delta;
 try{
  while(carry>=1/120){physics(1/120);carry-=1/120}
  if(!minimal)room();
  elastic();
  // Signs stay above every projectile, stain and particle. A voice overlay
  // can cover the room during a follow-up dictation without moving the signs.
  if(!minimal&&summaryAgents.size)drawSummaries(fx,people,summaryAgents,{
   clock,dark,reduced:!!reducedMotion?.matches,roomY,scale:actorScale(),top:safeTop+60,bottom:layout.roomFloor,title
  });
  if(voiceFx.open)drawVoice(fx,voiceFx,0,{
   dark,style:voiceStyle,transcript:transcriptLabel(),bottom:layout.top-19,
   partial:recording()&&draft.value.startsWith(voiceBase)?draft.value.slice(voiceBase.length):''
  });
  consecutiveFrameErrors=0
 }catch{
  carry=0;
  consecutiveFrameErrors++;
  // A draw may have thrown inside save()/clip(). Reset both stacks before
  // the next frame, without logging prompt or session content.
  home.dataset.frameErrors=String(Number(home.dataset.frameErrors||0)+1);
  if(consecutiveFrameErrors<=5){
   for(const c of [ctx,fx]){
    c.canvas.height=2*H;c.setTransform(2,0,0,2,0,0);c.imageSmoothingQuality='high'
   }
  }
  cancelInteractions()
 }
}
frame=requestAnimationFrame(tick);
home.dataset.ready='true';

 return ()=>{disposed=true;taps.cancel();clearPouchHold();void Promise.resolve(localModelSub?.remove?.()).catch(()=>{});void Promise.resolve(audioLevelSub?.remove?.()).catch(()=>{});listener.abort();clearTimeout(clickTimer);clearTimeout(noticeTimer);clearTimeout(offlineTimer);cancelAnimationFrame(frame);link?.close()}
}
