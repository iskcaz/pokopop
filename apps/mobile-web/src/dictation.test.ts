import {afterEach,describe,expect,it,vi} from 'vitest';
import {bindDictation} from './dictation.js';

const deferred=():{promise:Promise<any>;resolve:(value:any)=>void}=>{let resolve!:(value:any)=>void;const promise=new Promise<any>(r=>{resolve=r});return {promise,resolve}};
const flush=async()=>{for(let i=0;i<20;i++)await Promise.resolve()};
function setup(native:any={},setRecording?:(options:{active:boolean})=>Promise<void>){
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout','performance']});
 const listeners:Record<string,(data:any)=>void>={};
 const removed:any[]=[];
 native={checkPermissions:vi.fn(async()=>({speechRecognition:'granted'})),
  requestPermissions:vi.fn(),start:vi.fn(async()=>{}),stop:vi.fn(async()=>{}),
  addListener:vi.fn(async(name,callback)=>{listeners[name]=callback;const remove=vi.fn(async()=>{});removed.push(remove);return {remove}}),...native};
 const win:any=new EventTarget();
 win.Capacitor={isNativePlatform:()=>true,Plugins:{SpeechRecognition:native,PokeDeckAudio:setRecording?{setRecording}:undefined}};
 vi.stubGlobal('window',win);
 const button:any={setAttribute:vi.fn(),setPointerCapture:vi.fn()};
 const draft:any=new EventTarget();Object.assign(draft,{value:'已有',focus:vi.fn()});
 const signal=new AbortController();
 const notice=vi.fn(),resumeAudio=vi.fn(),onDone=vi.fn();
 const binding=bindDictation(button,draft,{audio:()=>null,resumeAudio,ready:()=>true,loadBody:()=>{},update:()=>{},notice,signal:signal.signal,haptic:()=>{},onDone});
 const event={pointerId:1,button:0,isPrimary:true,clientY:760,preventDefault(){}};
 return {native,button,draft,listeners,removed,binding,notice,resumeAudio,onDone,
  press:()=>button.onpointerdown(event),
  release:()=>{vi.advanceTimersByTime(250);button.onpointerup(event)},
  cancel:()=>signal.abort()};
}
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals()});
describe('native dictation lifecycle',()=>{
 it('rebases an active dictation session when the previously sent draft is confirmed',async()=>{
  const s=setup();s.press();await flush();
  s.listeners.partialResults?.({matches:['保留听写']});
  expect(s.draft.value).toBe('已有保留听写');
  s.binding.delivered('已有');
  expect(s.draft.value).toBe('保留听写');
  s.listeners.partialResults?.({matches:['保留听写继续']});
  expect(s.draft.value).toBe('保留听写继续');
  s.release();s.listeners.listeningState?.({state:'stopped'});
  expect(s.onDone).toHaveBeenLastCalledWith({heard:true,aborted:false,text:'保留听写继续'});
 });
 it('rebases before any partial transcript arrives without restoring the old sent text',async()=>{
  const s=setup();s.press();await flush();
  s.binding.delivered('已有');
  expect(s.draft.value).toBe('');
  s.listeners.partialResults?.({matches:['新的听写']});
  expect(s.draft.value).toBe('新的听写');
  s.release();s.listeners.listeningState?.({state:'stopped'});
  expect(s.onDone).toHaveBeenLastCalledWith({heard:true,aborted:false,text:'新的听写'});
 });
 it('resumes Web Audio only after the recognizer releases the microphone and playback is restored',async()=>{
  const stop=deferred(),playback=deferred();
  const setRecording=vi.fn(async({active})=>{if(!active)await playback.promise});
  const s=setup({stop:()=>stop.promise},setRecording);
  s.press();await flush();s.release();
  expect(setRecording.mock.calls).toEqual([[{active:true}]]);
  expect(s.resumeAudio).not.toHaveBeenCalled();
  stop.resolve(undefined);await flush();
  expect(setRecording.mock.calls).toEqual([[{active:true}],[{active:false}]]);
  expect(s.binding.active()).toBe(true);
  expect(s.resumeAudio).not.toHaveBeenCalled();
  playback.resolve(undefined);await flush();
  expect(s.resumeAudio).toHaveBeenCalledOnce();
  expect(s.binding.active()).toBe(false);
 });
 it('relinquishes the session without opening the microphone when released during the native handoff',async()=>{
  const pending=deferred();
  const setRecording=vi.fn(async({active})=>{if(active)await pending.promise});
  const s=setup({},setRecording);
  s.press();await flush();s.release();
  pending.resolve(undefined);await flush();
  expect(s.native.start).not.toHaveBeenCalled();
  expect(setRecording.mock.calls).toEqual([[{active:true}],[{active:false}]]);
  expect(s.resumeAudio).toHaveBeenCalledOnce();
 });
 it('serializes a cancelled recording, playback restoration and immediate re-press without playing over the microphone',async()=>{
  const force=deferred(),events:string[]=[];
  const s=setup({forceStop:()=>force.promise},async({active})=>{events.push(active?'record':'play')});
  s.press();await flush();
  s.button.onpointerup({pointerId:1});
  s.press();await flush();
  expect(events).toEqual(['record']);
  force.resolve(undefined);await flush();
  expect(events).toEqual(['record','play','record']);
  expect(s.resumeAudio).not.toHaveBeenCalled();
  s.listeners.listeningState?.({state:'stopped'});await flush();
  expect(events).toEqual(['record','play','record','play']);
  expect(s.resumeAudio).toHaveBeenCalledOnce();
 });
 it('never starts recording when released during permission check',async()=>{
  const pending=deferred();const s=setup({checkPermissions:()=>pending.promise});
  s.press();s.release();pending.resolve({speechRecognition:'granted'});await flush();
  expect(s.native.start).not.toHaveBeenCalled();expect(s.binding.active()).toBe(false);
 });
 it('removes late listeners without starting after release',async()=>{
  const pending=deferred();const remove=vi.fn(async()=>{});
  const s=setup({addListener:()=>pending.promise});
  s.press();await flush();s.release();pending.resolve({remove});await flush();
  expect(remove).toHaveBeenCalledOnce();expect(s.native.start).not.toHaveBeenCalled();
 });
 it('stops a pending native start as soon as it resolves after release',async()=>{
  const pending=deferred();const s=setup({start:vi.fn(()=>pending.promise)});
  s.press();await flush();s.release();pending.resolve({});await flush();
  expect(s.native.stop).toHaveBeenCalledOnce();expect(s.binding.active()).toBe(false);
 });
 it('keeps listening through the native two-second final-result window',async()=>{
  const pending=deferred();const s=setup({stop:vi.fn(()=>pending.promise)});
  s.press();await flush();s.release();vi.advanceTimersByTime(1500);
  expect(s.binding.active()).toBe(true);
  s.listeners.partialResults?.({matches:['最终文字']});
  expect(s.draft.value).toBe('已有最终文字');
  pending.resolve(undefined);await flush();expect(s.binding.active()).toBe(false);
  expect(s.removed.every(remove=>remove.mock.calls.length===1)).toBe(true);
 });
 it('cleans up and restores the UI when native recognition ends by itself',async()=>{
  const s=setup();s.press();await flush();s.listeners.listeningState?.({state:'stopped',reason:'error'});
  expect(s.binding.active()).toBe(false);expect(s.notice).toHaveBeenCalledOnce();
 });
 it('enables iOS native punctuation and uses forceStop on abort/commit to avoid 2s lockouts',async()=>{
  const forceStop=vi.fn(async()=>{});
  const pendingStop=deferred();
  const s=setup({forceStop,stop:vi.fn(()=>pendingStop.promise)});
  s.press();await flush();
  expect(s.native.start).toHaveBeenCalledWith(expect.objectContaining({language:'zh-CN',partialResults:true,addPunctuation:true}));
  s.release();
  expect(s.native.stop).toHaveBeenCalledOnce();
  s.binding.commit();
  await flush();
  expect(forceStop).toHaveBeenCalledOnce();
  expect(s.binding.active()).toBe(false);
 });
 it('uses forceStop when a quick tap finishes while native start is still resolving',async()=>{
  const pending=deferred();
  const forceStop=vi.fn(async()=>{});
  const s=setup({start:vi.fn(()=>pending.promise),forceStop});
  s.press();await flush();
  s.button.onpointerup({pointerId:1,button:0,isPrimary:true,preventDefault(){}});
  pending.resolve({});await flush();
  expect(forceStop).toHaveBeenCalledOnce();
  expect(s.native.stop).not.toHaveBeenCalled();
  expect(s.binding.active()).toBe(false);
 });
 it('serializes native start/forceStop so a delayed quick-tap never kills an immediate second hold',async()=>{
  const firstStart=deferred(),firstForce=deferred();
  let starts=0,activeId=0;
  const order:string[]=[];
  const s=setup({
   start:vi.fn(()=>{
    activeId=++starts;
    order.push('start:'+activeId);
    return starts===1?firstStart.promise:Promise.resolve();
   }),
   forceStop:vi.fn(()=>{
    order.push('force:'+activeId);
    activeId=0;
    return firstForce.promise;
   })
  });
  s.press();await flush();
  // Quick tap release (<180ms) while first start() is still pending
  s.button.onpointerup({pointerId:1,button:0,isPrimary:true,preventDefault(){}});
  // Immediately start a second hold before first start() settles
  s.button.onpointerdown({pointerId:2,button:0,isPrimary:true,preventDefault(){}});
  await flush();
  expect(order).toEqual(['start:1']);
  // First start resolves: must wait for forceStop(1) to finish BEFORE starting session 2
  firstStart.resolve({});
  await flush();
  expect(order).toEqual(['start:1','force:1']);
  expect(starts).toBe(1);
  firstForce.resolve(undefined);
  await flush();
  expect(order).toEqual(['start:1','force:1','start:2']);
  expect(activeId).toBe(2);
  expect(s.binding.held()).toBe(true);
 });
 it('supports external pouch hold begin/end without stealing button capture and reports onDone cleanly',async()=>{
  const s=setup();
  const externalEvent={pointerId:9,button:0,isPrimary:true,preventDefault:vi.fn()};
  s.binding.begin(externalEvent);
  await flush();
  expect(s.button.setPointerCapture).not.toHaveBeenCalled();
  expect(s.binding.held()).toBe(true);
  s.listeners.partialResults?.({matches:['帮我看下状态']});
  vi.advanceTimersByTime(260);
  s.binding.end(externalEvent);
  await flush();
  expect(s.onDone).toHaveBeenCalledWith({heard:true,aborted:false,text:'已有帮我看下状态'});
  s.onDone.mockClear();
  s.binding.begin({pointerId:10,button:0,isPrimary:true,preventDefault:vi.fn()});
  await flush();
  s.binding.cancel();
  await flush();
  expect(s.onDone).toHaveBeenCalledWith(expect.objectContaining({aborted:true}));
 });
 it('discards only the interim suffix when a pouch release cancels speech',async()=>{
  const s=setup();
  const down={pointerId:2,button:0,isPrimary:true,clientY:760};
  s.binding.begin(down);await flush();
  s.listeners.partialResults?.({matches:['临时结果']});
  s.binding.move({...down,clientY:702});
  expect(s.binding.cancelling()).toBe(true);
  s.binding.end({...down,clientY:702});await flush();
  expect(s.draft.value).toBe('已有');
  expect(s.onDone).toHaveBeenCalledWith(expect.objectContaining({aborted:true}));
 });
 it('allows the separate key to slide back without cancelling on the subsequent capture release',async()=>{
  const stop=deferred();
  const s=setup({stop:()=>stop.promise});s.press();await flush();
  s.button.onpointermove({pointerId:1,clientY:700});
  s.button.onpointermove({pointerId:1,clientY:706});
  expect(s.binding.cancelling()).toBe(true);
  s.button.onpointermove({pointerId:1,clientY:720});
  expect(s.binding.cancelling()).toBe(false);
  s.release();s.button.onlostpointercapture({pointerId:1});
  s.listeners.partialResults?.({matches:['最终结果']});
  stop.resolve({});await flush();
  expect(s.onDone).toHaveBeenCalledWith({heard:true,aborted:false,text:'已有最终结果'});
 });
 it('does not submit on interrupted capture or on unsolicited recognition end',async()=>{
  for(const event of ['onpointercancel','onlostpointercapture','end']){
   const s=setup();s.press();await flush();
   s.listeners.partialResults?.({matches:['未确认']});
   if(event==='end')s.listeners.listeningState?.({state:'stopped'});
   else s.button[event]({pointerId:1});
   s.release();await flush();
   expect(s.draft.value).toBe(event==='end'?'已有未确认':'已有');
   expect(s.onDone).toHaveBeenCalledOnce();
   expect(s.onDone).toHaveBeenCalledWith(expect.objectContaining({aborted:true}));
  }
 });
 it('honors the cancel zone on early native end without overwriting manual edits',async()=>{
  for(const edited of [false,true]){
   const s=setup();s.press();await flush();
   s.listeners.partialResults?.({matches:['未确认']});
   s.button.onpointermove({pointerId:1,clientY:690});
   if(edited)s.draft.value='手改文字';
   s.listeners.listeningState?.({state:'stopped'});
   expect(s.draft.value).toBe(edited?'手改文字':'已有');
   expect(s.onDone).toHaveBeenCalledWith(expect.objectContaining({aborted:true}));
  }
 });
 it('routes ios_local and mac_local recordings through PokeDeckVoice and triggers onDone cleanly',async()=>{
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout','performance']});
  const voicePlugin={
   startRecording:vi.fn(async()=>({ok:true})),
   stopRecording:vi.fn(async({mode})=>mode==='ios_local'
    ?{ok:true,text:'手机离线识别结果',durationMs:900}
    :{ok:true,audioBase64:'AAAA',mime:'audio/mp4',durationMs:1100}),
   cancelRecording:vi.fn(async()=>({ok:true})),
   getLocalModelStatus:vi.fn(async()=>({state:'ready',variant:'small',progress:1,downloadedVariants:['small'],activeVariant:'small'})),
   downloadLocalModel:vi.fn(async()=>({state:'ready',variant:'small',progress:1,downloadedVariants:['small'],activeVariant:'small'})),
   deleteLocalModel:vi.fn(async()=>({state:'idle',variant:'small',progress:0,downloadedVariants:[],activeVariant:'small'})),
  };
  const win:any=new EventTarget();
  win.Capacitor={isNativePlatform:()=>true,Plugins:{PokeDeckVoice:voicePlugin}};
  vi.stubGlobal('window',win);
  const button:any={setAttribute:vi.fn(),setPointerCapture:vi.fn()};
  const draft:any=new EventTarget();Object.assign(draft,{value:'',focus:vi.fn()});
  const signal=new AbortController();
  let mode='ios_local';
  const onDone=vi.fn(),onTranscribing=vi.fn(),notice=vi.fn();
  const transcribeMac=vi.fn(async()=>({ok:true,text:'电脑本地模型结果'}));
  const binding=bindDictation(button,draft,{
   audio:()=>null,ready:()=>true,loadBody:()=>{},update:()=>{},notice,signal:signal.signal,haptic:()=>{},
   engine:()=>mode,transcribeMac,canMacAsr:()=>({ok:true}),onDone,onTranscribing
  });
  const ev={pointerId:3,button:0,isPrimary:true,preventDefault:vi.fn()};
  binding.begin(ev);await flush();
  expect(voicePlugin.startRecording).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(400);
  binding.end(ev);await flush();
  expect(draft.value).toBe('手机离线识别结果');
  expect(onDone).toHaveBeenLastCalledWith({heard:true,aborted:false,text:'手机离线识别结果'});
  expect(onTranscribing).toHaveBeenCalledWith(true);
  expect(onTranscribing).toHaveBeenLastCalledWith(false);

  draft.value='';mode='mac_local';
  const ev2={pointerId:4,button:0,isPrimary:true,preventDefault:vi.fn()};
  binding.begin(ev2);await flush();
  vi.advanceTimersByTime(400);
  binding.end(ev2);await flush();
  expect(transcribeMac).toHaveBeenCalledWith('AAAA','audio/mp4');
  expect(draft.value).toBe('电脑本地模型结果');
  expect(onDone).toHaveBeenLastCalledWith({heard:true,aborted:false,text:'电脑本地模型结果'});
 });
 it('heals dropped pointerup via window fallback, pagehide, stale primary pointer commit, and hung native start timeout',async()=>{
  const s=setup();
  s.button.setPointerCapture=vi.fn(()=>{throw new Error('NotFoundError')});
  s.press();await flush();
  expect(s.binding.held()).toBe(true);
  // Window pointerup heals a missed button capture release
  vi.advanceTimersByTime(250);
  window.dispatchEvent(Object.assign(new Event('pointerup'),{pointerId:1}));
  await flush();
  expect(s.binding.held()).toBe(false);
  expect(s.binding.active()).toBe(false);

  // New primary pointerId heals an orphaned active dictation
  s.press();await flush();
  expect(s.binding.held()).toBe(true);
  s.binding.commit(99);
  await flush();
  expect(s.binding.held()).toBe(false);
  expect(s.binding.active()).toBe(false);

  // pagehide cancels active dictation cleanly
  s.press();await flush();
  expect(s.binding.held()).toBe(true);
  window.dispatchEvent(new Event('pagehide'));
  await flush();
  expect(s.binding.held()).toBe(false);

  // Hung native start times out rather than deadlocking the voice queue forever
  const hung=setup({start:vi.fn(()=>new Promise(()=>{}))});
  hung.press();await flush();
  expect(hung.binding.held()).toBe(true);
  vi.advanceTimersByTime(12500);
  await flush();
  expect(hung.binding.held()).toBe(false);
  expect(hung.binding.active()).toBe(false);
 });
 it('reverts retracted empty interim results so heard stays false and auto-send cannot fire ghost text',async()=>{
  const s=setup();s.press();await flush();
  s.listeners.partialResults?.({matches:['嗯']});
  expect(s.draft.value).toBe('已有嗯');
  s.listeners.partialResults?.({matches:['']});
  expect(s.draft.value).toBe('已有');
  s.release();s.listeners.listeningState?.({state:'stopped'});await flush();
  expect(s.onDone).toHaveBeenLastCalledWith({heard:false,aborted:false,text:'已有'});
 });
});
