import type { AgentTask } from '@vpad/protocol';

export function trustedDeviceDisplayName(deviceName:string|undefined,clientType:string){
  return deviceName||(clientType==='ios_app'?'iPhone App':clientType==='android_app'?'Android App':clientType==='web'?'网页端':'已配对设备');
}

const looks = new Map<string,number>([
  ['antigravity',0],['gemini',0],['chatgpt',1],['codex',1],['claude',2],['deepseek',3],
  ['doubao',4],['豆包',4],['workbuddy',5],['grok',6],['kimi',7],['qwen',8],['通义千问',8],
  ['glm',9],['智谱',9],['cursor',10],['visual studio code',10],['terminal',11],['终端',11],['iterm2',11]
]);

// Text-only mode uses a stable, high-contrast badge for every provider. Known
// providers get deliberate marks and colors so similarly named assistants do
// not collapse into one green initial. Unknown names use a deterministic hash.
const BRAND_BADGES: Record<string,{label:string;color:string}> = {
  antigravity:{label:'AG',color:'#4678b8'}, gemini:{label:'GM',color:'#5668b8'},
  chatgpt:{label:'GP',color:'#2f8b78'}, 'chat gpt':{label:'GP',color:'#2f8b78'}, gpt:{label:'GP',color:'#2f8b78'}, openai:{label:'GP',color:'#2f8b78'}, codex:{label:'CX',color:'#3d856e'},
  claude:{label:'CL',color:'#a15f4d'}, 'claude code':{label:'CC',color:'#a15f4d'},
  deepseek:{label:'DS',color:'#3977a6'}, doubao:{label:'豆',color:'#c46e58'}, '豆包':{label:'豆',color:'#c46e58'},
  workbuddy:{label:'WB',color:'#8270ad'}, grok:{label:'GK',color:'#956d3f'},
  kimi:{label:'KM',color:'#4c7ca5'}, qwen:{label:'QW',color:'#b37247'}, '通义千问':{label:'QW',color:'#b37247'},
  glm:{label:'GL',color:'#4d8b88'}, '智谱':{label:'GL',color:'#4d8b88'},
  cursor:{label:'CR',color:'#506b8d'}, 'visual studio code':{label:'VS',color:'#527d9b'},
  terminal:{label:'>_',color:'#5d6874'}, '终端':{label:'>_',color:'#5d6874'}, iterm2:{label:'>_',color:'#5d6874'}
};
const BRAND_COLORS=['#4678b8','#5668b8','#2f8b78','#a15f4d','#3977a6','#8270ad','#956d3f','#4c7ca5','#b37247','#4d8b88','#506b8d','#5d6874'];
function brandHash(value:string){
  let hash=2166136261;
  for(const char of value)hash=Math.imul(hash^char.charCodeAt(0),16777619)>>>0;
  return hash>>>0;
}
function genericBrandLabel(brand:string){
  const parts=brand.trim().split(/\s+/).filter(Boolean);
  if(!parts.length)return '?';
  if(parts.length>1){
    const first=parts[0]??'',second=parts[1]??'';
    return ((first[0]??'?')+(second[0]??'?')).toUpperCase();
  }
  const chars=Array.from(parts[0]??'');
  return chars.length>1?chars.slice(0,2).join('').toUpperCase():(chars[0]??'?');
}
export function brandBadge(brand:string){
  const key=brand.trim().toLowerCase();
  const known=BRAND_BADGES[key];
  if(known)return known;
  const hash=brandHash(key||'?');
  return {label:genericBrandLabel(brand),color:BRAND_COLORS[hash%BRAND_COLORS.length]};
}
export function profile(brand:string) {
  const key=brand.toLowerCase();
  const art=looks.get(key);
  return {brand, art:art??11, chat:art!==undefined && ![5,10,11].includes(art),
    label:key==='visual studio code'?'VS Code':brand, generic:art===undefined};
}

type Resident={seated:boolean;sleeping?:boolean};
export function seats<T extends Resident & {state:string;recent:number}>(all:readonly T[],focus?:T){
  const priority=(a:T)=>a.state==='wait'?3:a.state==='work'?2:a.seated?1:0;
  const awake=all.filter(a=>!a.sleeping);
  const next=awake.sort((a,b)=>priority(b)-priority(a)||b.recent-a.recent).slice(0,6);
  if(focus&&awake.includes(focus)&&!next.includes(focus))next[next.length-1]=focus;
  return next;
}

// Both views use the same seats. The canvas supplies their physical order.
export function messageTargets<T extends Resident>(people:readonly T[],seatedTeam?:readonly T[]):T[]{
  const awake=people.filter(a=>!a.sleeping);
  const team=(seatedTeam??awake).filter(a=>a.seated&&!a.sleeping);
  return team.length?team.filter(a=>awake.includes(a)):awake;
}

export function aliasStore(storage: Pick<Storage,'getItem'|'setItem'>) {
  const key='vpad.pokedeck.aliases.v1';
  const names=new Map<string,string>();
  try{
    for(const [k,v] of Object.entries(JSON.parse(storage.getItem(key)??'{}')))
      if(typeof v==='string')names.set(k,v);
  }catch{ /* local-only fallback */ }
  function set(brand:string,id:string,value:string) {
    const k=brand+'::'+id;
    if(value.trim())names.set(k,value.trim());else names.delete(k);
    try{storage.setItem(key,JSON.stringify(Object.fromEntries(names)))}catch{ /* in memory */ }
  }
  function get(brand:string,id:string){return names.get(brand+'::'+id)}
  function inherit(brand:string,from:string,to:string){
    const value=get(brand,from);
    if(!from.startsWith('new:')||!value||to.startsWith('new:'))return;
    names.delete(brand+'::'+from);
    set(brand,to,value);
  }
  return {get,set,inherit};
}

// The host reuses new:<bundle>. Never match by title or by position alone.
export function successor(previous:string[],tasks:AgentTask[]){
  const added=tasks.filter(t=>!t.taskId.startsWith('new:')&&!previous.includes(t.taskId));
  return added.length===1?added[0]:undefined;
}

export type Kind='toy'|'rest'|'quick'|'body'|'create'|'escape'|'approve'|'reject';
export function actionFor(kind:Kind,status?:AgentTask['status']){
  if(kind==='toy')return null;
  if(kind==='rest')return status==='busy'||status==='waiting'?'interrupt':null;
  if(kind==='escape')return 'interrupt';
  if(kind==='create')return 'new_chat';
  if(kind==='approve'||kind==='reject')return kind;
  return 'send';
}
export function clearsDraft(kind:Kind,ok:boolean,sent:string,current:string,revision:number,now:number){
  return kind==='body'&&ok&&revision===now&&sent===current;
}

export const DESK_NAP_SECONDS=600;
type Actual='idle'|'work'|'wait';
type DisplayState=Actual|'done'|'nap';
export function deskState(){
  return {
    seated:false,seatedSince:0,completedBadge:false,state:'idle' as DisplayState,actual:'idle' as Actual,
    sentWork:false,sentTaskId:'',latchUntil:0,interrupted:false,finish:-1,until:0
  };
}
type Desk=ReturnType<typeof deskState>;

export function takeSeat(a:Desk,clock:number){
  if(!a.seated)a.seatedSince=clock;
  a.seated=true;
  if(a.state==='nap'){a.state='idle';a.until=0}
}

function clearSent(a:Desk){
  a.sentWork=false;a.sentTaskId='';a.latchUntil=0;
}

export function leaveDesk(a:Desk,clock:number,nap=false){
  clearSent(a);
  a.seated=false;a.completedBadge=false;
  a.state=nap?'nap':'idle';a.until=nap?clock+9:0;
}

// A successful send may precede the first desktop status by several polls.
export function sentToDesk(a:Desk,taskId:string,clock:number,submitted:boolean){
  takeSeat(a,clock);
  a.completedBadge=false;a.interrupted=false;a.until=0;
  if(a.actual!=='idle'){a.state=a.actual;return}
  if(submitted){
    a.sentWork=true;a.sentTaskId=taskId;a.latchUntil=clock+7;a.state='work';
  }else if(!a.sentWork){
    a.state='idle';a.seatedSince=clock;
  }
}

export function resolveAgentStatus(a:Desk,actual:Actual,clock:number,realStatus=true){
  const prev=a.actual;
  a.actual=actual;
  const enteredWait=actual==='wait'&&prev!=='wait';
  const completed=actual==='idle'&&prev!=='idle'&&!a.interrupted;
  a.interrupted=false;
  if(actual!=='idle'){
    takeSeat(a,clock);
    clearSent(a);
    a.state=actual;a.completedBadge=false;a.until=0;
  }else if(completed){
    takeSeat(a,clock);
    clearSent(a);
    a.state='done';a.completedBadge=true;a.finish=clock;a.until=clock+2.4;
  }else if(a.sentWork&&realStatus&&clock>=a.latchUntil){
    clearSent(a);
    a.state='idle';a.seatedSince=clock;
  }
  return {completed,enteredWait};
}

export function settleAgent(a:Desk,clock:number){
  if((a.state!=='done'&&a.state!=='nap')||clock<a.until)return false;
  a.state='idle';a.until=0;
  return true;
}

export function deskDozing(a:Desk,clock:number,aimed=false){
  return a.seated&&a.state==='idle'&&!a.completedBadge&&!aimed&&clock-a.seatedSince>DESK_NAP_SECONDS;
}

// Never redirect an interrupt to another conversation just because selection changed.
export function restTask(a:Desk & {tasks:readonly AgentTask[];id?:string|null}){
  if(a.completedBadge||a.state==='done')return;
  const active=a.tasks.filter(t=>t.status==='busy'||t.status==='waiting');
  if(active.length)return active.find(t=>t.taskId===a.id)??(active.length===1?active[0]:undefined);
  if(a.sentWork)return a.tasks.find(t=>t.taskId===a.sentTaskId);
}

// Approvals always scan the full online roster, including the bedroom.
export function pickPendingApproval<T extends {tasks:readonly AgentTask[];sleeping?:boolean}>(
  agents:readonly T[],
  preferred?:T|null,
):{agent:T;task:AgentTask}|null{
  const findTask=(agent:T)=>agent.tasks.find(t=>t.status==='waiting'&&t.pendingApproval);
  if(preferred&&agents.includes(preferred)){
    const task=findTask(preferred);
    if(task)return {agent:preferred,task};
  }
  for(const agent of agents){
    const task=findTask(agent);
    if(task)return {agent,task};
  }
  return null;
}

export function partitionAgents<T extends {sleeping?:boolean}>(agents:readonly T[]){
  const awake:T[]=[],asleep:T[]=[];
  for(const a of agents)(a.sleeping?asleep:awake).push(a);
  return {awake,asleep};
}

export function resolveDropZone<T extends {x:number;y:number;place:number}>(
  p:{x:number;y:number},
  actor:T,
  team:readonly T[],
  slots:readonly (readonly [number,number])[],
  people:readonly T[],
){
  if(p.y>=334||team.some(b=>b!==actor&&Math.hypot(p.x-b.x,p.y-b.y+32)<79))return -1;
  return slots
    .map(([sx,sy],i)=>({i,d:Math.hypot(p.x-sx,p.y-sy)}))
    .filter(slot=>!people.some(b=>b!==actor&&b.place===slot.i))
    .sort((u,v)=>u.d-v.d)[0]?.i ?? 0;
}
