import {
  MAX_TEXT_CHARS,
  type AdminRequest,
  type AdminResponse,
  type AgentTask,
  type AudioTranscribeChunk,
  type HostSnapshot,
  type ProtocolMessage,
} from '@vpad/protocol';
import {
  EncryptedSocket,
  getPairingShortCode,
  type EndpointResolver,
  type Pairing,
  type TransportKind,
} from './protocol-client.js';
import { resolveLanDirectUrl } from './native-pairing.js';
import { actionFor, type Kind } from './pokedeck-state.js';
import { splitAudioBase64Chunks } from './voice-engine.js';

const ACK_TIMEOUT_MS = 8000;
const ASR_TIMEOUT_MS = 22_000;
const ADMIN_TIMEOUT_MS = 8000;
const ASR_ERRORS: Record<string,string> = {
  UNPAIRED: "手机未授权，请在设置里退出重配后再用电脑转写",
  ASR_UNAVAILABLE: "电脑端离线语音尚未初始化，请在电脑终端运行 pnpm setup:mac-asr",
  AUDIO_INVALID: "音频格式无效，请重试",
  ASR_FAILED: "电脑转写没听清，请再说一次",
  RATE_LIMITED: "转写太频繁，请稍等几秒再试",
  TOO_LARGE: "单次录音过长，请分段说",
};
const ADMIN_ERRORS: Record<string,string> = {
  UNPAIRED: "当前设备未授权，请重新配对",
  FORBIDDEN: "仅主控手机 App 可执行管理操作，请通过同 Wi-Fi 6 位码配对获取主控权",
  INVALID_TARGET: "目标设备无效或已撤销",
  CANNOT_REVOKE_SELF: "不能撤销当前正在使用的主控设备",
};
const FAILURE_MESSAGES: Record<string,string> = {
  UNPAIRED: "手机未授权或配对已过期，请在设置里点「退出重配」，通过附近电脑或扫一扫重新连接",
  NOT_EDITABLE_FOCUS: "未能对焦到电脑端聊天输入框，请先点开目标窗口再试",
  SECURE_INPUT_ACTIVE: "电脑端正在密码/安全输入状态，已拦截以保护隐私",
  TARGET_NOT_FOUND: "电脑端找不到该窗口或会话，草稿已保留",
  NOT_WHITELISTED: "该应用不在电脑端允许列表内，草稿已保留",
  INJECT_FAILED: "电脑端切窗或粘贴未完成，草稿已保留，请重试",
  RATE_LIMITED: "发送太频繁，请稍候一秒再试",
  DESKTOP_REQUIRED: "电脑端尚未上线，正在自动重连…",
  REPLACED: "已在另一个页面接管连接，本页已暂停重连",
};
type Events={
  snapshot:(s:HostSnapshot)=>void;
  status:(online:boolean,host:string,code:string,transport?:TransportKind)=>void;
  notice:(message:string)=>void;
};
export interface ConnectOptions {
  resolveEndpoint?: EndpointResolver;
}
export type AdminActionInput =
  | { action: "list_devices" }
  | { action: "host_health" }
  | { action: "revoke_device"; targetDeviceId: string }
  | { action: "set_pairing_lock"; locked: boolean };

const defaultEndpointResolver: EndpointResolver = async (pairing, preferLan) => {
  if (preferLan && pairing.hostId) {
    const lanUrl = await resolveLanDirectUrl(pairing.hostId);
    if (lanUrl) return { url: lanUrl, transport: "lan" };
  }
  if (pairing.relay) {
    return { url: pairing.relay, transport: "relay" };
  }
  if (!preferLan && pairing.hostId) {
    const lanUrl = await resolveLanDirectUrl(pairing.hostId);
    if (lanUrl) return { url: lanUrl, transport: "lan" };
  }
  return null;
};

export function connect(pairing:Pairing,events:Events,options?:ConnectOptions){
  let relay=false,desktop=false,fresh=false,stopped=false,replaced=false;
  let host='',code='',activeTransport:TransportKind|undefined,wake:WakeLockSentinel|undefined;
  let hiddenAt=0,lastInboundAt=Date.now(),stalePending=false;
  let pending:{id:string;timer:ReturnType<typeof setTimeout>;resolve:(error:string)=>void}|undefined;
  let pendingAsr:{id:string;timer:ReturnType<typeof setTimeout>;resolve:(res:{ok:boolean;text?:string;error?:string;durationMs?:number})=>void}|undefined;
  const pendingAdmin=new Map<string,{timer:ReturnType<typeof setTimeout>;resolve:(res:{ok:boolean;response?:AdminResponse;error?:string})=>void}>();
  const online=()=>!stopped&&relay&&desktop&&fresh;
  const update=()=>events.status(online(),host,code,activeTransport);
  function triggerReconnect(force:boolean){
    void client.reconnectNow(force).catch(()=>events.notice(globalThis.crypto?.subtle?
      '连接电脑失败，请检查网络或配对信息':'加密连接需要 HTTPS'));
  }
  function finishAsr(res:{ok:boolean;text?:string;error?:string;durationMs?:number}){
    if(!pendingAsr)return;
    const {timer,resolve}=pendingAsr;
    pendingAsr=undefined;clearTimeout(timer);resolve(res);
  }
  function failAllAdmin(error:string){
    for(const [id,entry] of pendingAdmin){
      clearTimeout(entry.timer);
      entry.resolve({ok:false,error});
      pendingAdmin.delete(id);
    }
  }
  function finish(error:string,timedOut=false){
    if(!pending)return;
    const {timer,resolve}=pending;
    pending=undefined;clearTimeout(timer);resolve(error);
    if(stalePending||timedOut){
      if(!stopped&&!replaced&&!document.hidden&&relay){
        stalePending=false;
        triggerReconnect(true);
      }else if(!stopped&&!replaced){
        stalePending=true;
      }
    }
  }
  function message(m:ProtocolMessage){
    if(stopped)return;
    lastInboundAt=Date.now();
    stalePending=false;
    if(m.type==='host.snapshot'&&relay&&desktop){
      fresh=true;host=m.hostName;
      if(m.capabilities?.transport)activeTransport=m.capabilities.transport;
      events.snapshot(m);update();
    }
    if(m.type==='delivery.ack'&&pending?.id===m.messageId){
      finish(m.ok?'':FAILURE_MESSAGES[m.reasonCode??'']??'未送达，草稿已保留');
    }
    if(m.type==='audio.transcript'&&pendingAsr?.id===m.requestId){
      finishAsr(m.ok?{ok:true,text:m.text??'',...(m.durationMs!==undefined?{durationMs:m.durationMs}:{})}:
        {ok:false,error:ASR_ERRORS[m.reasonCode??'']??'电脑转写失败，请重试'});
    }
    if(m.type==='admin.response'){
      const entry=pendingAdmin.get(m.requestId);
      if(entry){
        clearTimeout(entry.timer);
        pendingAdmin.delete(m.requestId);
        entry.resolve(m.ok?{ok:true,response:m}:{ok:false,response:m,error:ADMIN_ERRORS[m.reasonCode??'']??'管理操作未完成'});
      }
    }
  }
  const client=new EncryptedSocket(pairing,message,(r,d,transport)=>{
    if(stopped)return;
    if(r){lastInboundAt=Date.now();stalePending=false}
    relay=r;desktop=d;activeTransport=r?transport:undefined;
    if(!r||!d){
      fresh=false;
      finish('连接已断开或电脑端离线，送达状态未知，已保留草稿（不会自动重发）');
      finishAsr({ok:false,error:'电脑端已离线，转写中断'});
      failAllAdmin('电脑端已离线，管理操作未完成');
    }
    update();
  },error=>{
    if(stopped)return;
    if(error==='REPLACED')replaced=true;
    const label=FAILURE_MESSAGES[error]??'连接异常';
    if(pending)finish(label);
    else if(pendingAsr)finishAsr({ok:false,error:label});
    else if(pendingAdmin.size)failAllAdmin(label);
    else events.notice(label);
  },options?.resolveEndpoint??defaultEndpointResolver);
  async function resume(mayBeStale=false){
    if(stopped||replaced||document.hidden)return;
    const maybeHalfOpen=relay&&(stalePending||mayBeStale||Date.now()-lastInboundAt>=25_000);
    if(maybeHalfOpen&&pending){
      stalePending=true;
    }else if(!relay||maybeHalfOpen){
      stalePending=false;
      triggerReconnect(maybeHalfOpen||mayBeStale);
    }
    if(!wake||wake.released){
      wake=await navigator.wakeLock?.request('screen').catch(()=>undefined);
      if(stopped)void wake?.release();
    }
  }
  function onOnline(){void resume(true)}
  function onVisibility(){
    if(document.hidden){hiddenAt=Date.now();return}
    const sleptMs=hiddenAt?Date.now()-hiddenAt:0;
    hiddenAt=0;
    void resume(sleptMs>=10_000);
  }
  function onPageShow(event:PageTransitionEvent){
    if(event.persisted)void resume(true);
  }
  function onFocus(){
    void resume(false);
  }
  void getPairingShortCode(pairing).then(value=>{if(!stopped){code=value;update()}}).catch(()=>{});
  window.addEventListener('online',onOnline);
  window.addEventListener('focus',onFocus);
  document.addEventListener('visibilitychange',onVisibility);
  window.addEventListener('pageshow',onPageShow);
  void resume();
  return {
    focus(task:AgentTask){
      if(online())void client.send({type:'task.focus',agentBrand:task.agentBrand,taskId:task.taskId})
        .catch(()=>events.notice('切换窗口失败，请检查连接'));
    },
    send(task:AgentTask, kind:Kind,text:string,autoSubmit:boolean):Promise<string>{
      const action=actionFor(kind,task.status);
      if(!action)return Promise.resolve('');
      if(!online())return Promise.resolve('电脑离线，草稿已保留');
      if(pending)return Promise.resolve('请等待上一次投递确认');
      if(text.length>MAX_TEXT_CHARS)return Promise.resolve('单次最多 '+MAX_TEXT_CHARS+' 字，请分段发送');
      const messageId=crypto.randomUUID();
      const base={messageId,taskId:task.taskId,agentBrand:task.agentBrand};
      return new Promise(resolve=>{
        const timer=setTimeout(()=>finish('等待确认超时，送达状态未知，草稿已保留（请勿盲目重复发）',true),ACK_TIMEOUT_MS);
        pending={id:messageId,timer,resolve};
        void client.send(action==='send'?{...base,type:'task.send',text,autoSubmit}:{...base,type:'task.action',action})
          .catch(err=>{
            if(pending?.id===messageId)finish(err instanceof Error&&err.message.includes('exceeds relay limit')
              ?'内容编码后超出传输上限，请缩短后重试':'当前离线或发送失败，草稿已保留');
          });
      });
    },
    transcribe(audioBase64:string,mime:AudioTranscribeChunk['mime']):Promise<{ok:boolean;text?:string;error?:string;durationMs?:number}>{
      if(!online())return Promise.resolve({ok:false,error:'电脑未连接，无法使用电脑算力转写'});
      if(pendingAsr)return Promise.resolve({ok:false,error:'上一条语音正在转写中'});
      let chunks:string[];
      try{
        chunks=splitAudioBase64Chunks(audioBase64).chunks;
      }catch(err){
        const msg=err instanceof Error&&err.message==='AUDIO_TOO_LARGE'?'单次录音过长，请分段说':'没有录到有效声音';
        return Promise.resolve({ok:false,error:msg});
      }
      const requestId=crypto.randomUUID();
      return new Promise(resolve=>{
        const timer=setTimeout(()=>finishAsr({ok:false,error:'电脑转写超时，请稍后重试'}),ASR_TIMEOUT_MS);
        pendingAsr={id:requestId,timer,resolve};
        void (async()=>{
          for(let seq=0;seq<chunks.length;seq+=1){
            if(pendingAsr?.id!==requestId)return;
            await client.send({
              type:'audio.transcribe.chunk',
              requestId,
              seq,
              total:chunks.length,
              mime,
              data:chunks[seq]!,
            });
          }
        })().catch(()=>{
          if(pendingAsr?.id===requestId)finishAsr({ok:false,error:'发送语音给电脑失败，请检查网络'});
        });
      });
    },
    admin(input:AdminActionInput):Promise<{ok:boolean;response?:AdminResponse;error?:string}>{
      if(!online())return Promise.resolve({ok:false,error:'电脑离线，无法执行管理操作'});
      const requestId=crypto.randomUUID();
      const payload:AdminRequest={
        type:'admin.request',
        requestId,
        ...input,
        ...(pairing.adminToken?{adminToken:pairing.adminToken}:{}),
      };
      return new Promise(resolve=>{
        const timer=setTimeout(()=>{
          if(pendingAdmin.delete(requestId))resolve({ok:false,error:'电脑端未响应管理请求，请重试'});
        },ADMIN_TIMEOUT_MS);
        pendingAdmin.set(requestId,{timer,resolve});
        void client.send(payload).catch(()=>{
          const entry=pendingAdmin.get(requestId);
          if(entry){
            clearTimeout(entry.timer);
            pendingAdmin.delete(requestId);
            resolve({ok:false,error:'发送管理请求失败，请检查连接'});
          }
        });
      });
    },
    close(){
      stopped=true;finish('连接已关闭');finishAsr({ok:false,error:'连接已关闭'});failAllAdmin('连接已关闭');
      client.close();void wake?.release();
      window.removeEventListener('online',onOnline);
      window.removeEventListener('focus',onFocus);
      document.removeEventListener('visibilitychange',onVisibility);
      window.removeEventListener('pageshow',onPageShow);
    }
  };
}
