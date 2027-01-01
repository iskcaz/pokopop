import { createWebClipRecorder, getNativeVoicePlugin } from './voice-engine.js';

// Keep recognizer callbacks scoped to one press, including final results after stop().
/** @param {any} button @param {any} draft @param {any} options */
export function bindDictation(
 button,
 draft,
 {audio,resumeAudio,ready,loadBody,update,notice,signal,haptic,onDone,engine,transcribeMac,canMacAsr,onTranscribing,pointerY=e=>e.clientY}
){
 let current,nativeGate=Promise.resolve(),restoring=false;
 function withTimeout(promise,ms,msg){
  return new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>reject(new Error(msg)),ms);
   Promise.resolve(promise).then(value=>{clearTimeout(timer);resolve(value)},err=>{clearTimeout(timer);reject(err)})
  })
 }
 function resume(){
  if(current||signal.aborted||restoring)return;
  if(resumeAudio)resumeAudio();
  else audio()?.resume?.()?.catch(()=>{})
 }
 function fallback(reason){
  if(button.isConnected)draft.closest('#note')?.removeAttribute('hidden');
  draft.focus({preventScroll:true});
  if(reason)notice(reason)
 }
 function applyWords(s,words){
  if(current!==s||draft.value!==s.last)return;
  if(!words){
   if(!s.heard)return;
   s.heard=false;
   draft.value=s.last=s.base;
   update(true);
   return
  }
  const gap=/[a-z0-9]$/i.test(s.base)&&/^[a-z0-9]/i.test(words)?' ':'';
  s.heard=true;
  draft.value=s.last=s.base+gap+words;
  draft.scrollTop=draft.scrollHeight;
  update(true)
 }
 function finish(s,aborted=false){
  if(current!==s)return;
  // An engine can end on its own while the finger is still in the cancel zone.
  // Only discard interim words we still own. A new edit / commit must survive.
  const discard=s.cancelling&&s.heard&&draft.value===s.last;
  // An unsolicited end may leave useful text in the draft, but never send it.
  if(s.cancelling||!s.stopped)aborted=true;
  if(discard)draft.value=s.base;
  current=null;
  clearTimeout(s.timer);
  for(const sub of s.subs??[]){try{void sub.remove?.()?.catch?.(()=>{})}catch{}}
  button.setAttribute('aria-pressed','false');
  onTranscribing?.(false);
  if(s.session){
   // Wait for forceStop (including a cancelled, still pending start) before
   // switching away from playAndRecord. The next recording uses this same gate.
   restoring=true;
   void queueNative(async()=>{
    try{await withTimeout(s.session.setRecording({active:false}),8000,'音频会话恢复超时')}catch{}
    restoring=false;
    resume()
   })
  }else resume();
  if(!signal.aborted){
   update(!!discard);
   onDone?.({heard:Boolean(s.heard),aborted,text:draft.value})
  }
 }
 function queueNative(fn){
  const run=nativeGate.then(fn,fn);
  nativeGate=run.catch(()=>{});
  return run
 }
 function abort(s){
  if(s.clip){
   const stopClip=s.nativeVoice
    ?()=>Promise.resolve(s.nativeVoice.cancelRecording()).catch(()=>{})
    :s.webRec?()=>Promise.resolve(s.webRec.cancel()).catch(()=>{}):null;
   if(stopClip&&(s.started||s.starting)){
    s.started=false;
    void queueNative(()=>withTimeout(stopClip(),8000,'录音取消超时').catch(()=>{}))
   }
   finish(s,true);
   return
  }
  if(s.native&&s.started){
   s.started=false;
   void queueNative(()=>withTimeout((s.native.forceStop??s.native.stop)(),8000,'听写取消超时').catch(()=>{}));
  }
  finish(s,true);
  try{s.rec?.abort()}catch{}
 }
 function startClip(s){
  void queueNative(async()=>{
   try{
    if(current!==s||s.stopped){finish(s,true);return}
    s.starting=true;
    let res;
    try{
     res=s.nativeVoice
      ?await withTimeout(s.nativeVoice.startRecording(),12000,'录音启动超时，请重试')
      :await withTimeout(s.webRec.start(),12000,'录音启动超时，请重试');
    }finally{s.starting=false}
    if(current!==s||s.stopped){
     if(res?.ok){
      if(s.nativeVoice)await withTimeout(s.nativeVoice.cancelRecording(),8000,'录音取消超时').catch(()=>{});
      else await s.webRec?.cancel().catch(()=>{});
     }
     finish(s,true);
     return
    }
    if(res?.denied){finish(s,true);fallback('请在系统设置允许麦克风权限');return}
    if(!res?.ok){
     finish(s,true);
     if(!res?.cancelled)fallback('无法启动录音，请稍后重试');
     return
    }
    s.started=true
   }catch(err){
    if(current===s){
     finish(s,true);
     const msg=err&&typeof err==='object'&&'message' in err?String(err.message||''):'';
     fallback(msg||'无法启动录音，请检查麦克风权限')
    }
   }
  })
 }
 function stopClip(s){
  void queueNative(async()=>{
   try{
    if(current!==s)return;
    const res=s.nativeVoice
     ?await withTimeout(s.nativeVoice.stopRecording({mode:s.mode==='ios_local'?'ios_local':'mac_audio'}),35000,'语音转写超时，请重试')
     :await withTimeout(s.webRec.stop(),15000,'录音保存超时，请重试');
    s.started=false;
    if(current!==s)return;
    if(!res?.ok||res.cancelled||res.empty){
     finish(s,true);
     return
    }
    if(s.mode==='ios_local'){
     const text=String(res.text??'').trim();
     if(text)applyWords(s,text);
     finish(s,!text);
     return
    }
    if(!res.audioBase64||!res.mime){
     finish(s,true);
     return
    }
    const reply=await withTimeout(transcribeMac(res.audioBase64,res.mime),45000,'电脑转写超时，请重试');
    if(current!==s)return;
    if(!reply?.ok){
     finish(s,true);
     notice(reply?.error||'电脑转写失败，请重试');
     return
    }
    const text=String(reply.text??'').trim();
    if(text)applyWords(s,text);
    finish(s,!text)
   }catch(err){
    s.started=false;
    if(current===s){
     finish(s,true);
     const msg=err&&typeof err==='object'&&'message' in err?String(err.message||''):'';
     notice(msg||(s.mode==='ios_local'?'手机离线识别失败，请先在设置中下载语音包':'语音转写失败，请重试'))
    }
   }
  })
 }
 function startNative(s,native){
  void queueNative(async()=>{
   try{
    if(current!==s||s.stopped){finish(s,true);return}
    const perms=await withTimeout(native.checkPermissions?.(),8000,'权限检查超时');
    if(perms?.speechRecognition!=='granted'){
     const req=await withTimeout(native.requestPermissions?.(),30000,'权限请求超时');
     if(req?.speechRecognition!=='granted'){
      if(current===s){finish(s,true);fallback('请在系统设置允许麦克风与语音识别')}
      return
     }
    }
    if(current!==s||s.stopped){finish(s,true);return}
    async function listen(name,callback){
     const sub=await withTimeout(native.addListener(name,callback),8000,'听写监听超时');
     if(current!==s||s.stopped){void Promise.resolve(sub.remove()).catch(()=>{});return false}
     (s.subs??=[]).push(sub);
     return true
    }
    if(!await listen('partialResults',data=>{
     const text=Array.isArray(data?.matches)?String(data.matches[0]??'').trim():'';
     applyWords(s,text)
    }))return;
    if(!await listen('listeningState',data=>{
     if(current===s&&(data.state==='stopped'||data.status==='stopped')){
      finish(s,data.reason==='error');
      if(data.reason==='error')fallback('语音识别不可用，可用键盘听写')
     }
    }))return;
    s.starting=true;
    try{
     s.session=window.Capacitor?.Plugins?.PokeDeckAudio;
     if(s.session){
      await withTimeout(s.session.setRecording({active:true}),8000,'音频会话启动超时');
      if(current!==s||s.stopped){finish(s,true);return}
     }
     await withTimeout(native.start({language:'zh-CN',maxResults:1,partialResults:true,addPunctuation:true,popup:false}),12000,'语音启动超时');
     s.started=true
    }finally{s.starting=false}
    if(current!==s||s.stopped){
     s.started=false;
     await withTimeout((native.forceStop??native.stop)(),8000,'听写结束超时');
     finish(s,true)
    }
   }catch{
    if(current===s){finish(s,true);fallback('语音识别不可用，可用键盘听写')}
   }
  })
 }
 function press(e,capture,source){
  loadBody();
  const s=current={...source,id:e.pointerId,at:performance.now(),base:draft.value,last:draft.value,
   fromY:e.pointerId!=null?pointerY(e):null,cancelling:false};
  if(capture&&e.pointerId!=null){try{button.setPointerCapture?.(e.pointerId)}catch{/* pointer already released on iOS WebKit */}}
  button.setAttribute('aria-pressed','true');
  audio()?.suspend?.()?.catch(()=>{});
  update();
  return s
 }
 function start(e,capture=true){
  if(current||!ready()||e.isPrimary===false||e.button>0)return;
  const mode=engine?.()??'system';
  if(mode==='ios_local'||mode==='mac_local'){
   const nativeVoice=getNativeVoicePlugin();
   if(mode==='ios_local'&&!nativeVoice){
    notice('手机离线语音包仅支持在 iOS App 内使用');
    return
   }
   if(mode==='mac_local'){
    const macStatus=canMacAsr?.();
    if(macStatus&&!macStatus.ok){
     notice(macStatus.reason||'电脑未就绪，暂时无法使用电脑算力转写');
     return
    }
    if(!transcribeMac){
     notice('连接电脑后才能使用电脑算力转写');
     return
    }
   }
   if(capture)e.preventDefault();
   haptic?.('voice');
   const webRec=nativeVoice?null:createWebClipRecorder();
   startClip(press(e,capture,{clip:true,mode,nativeVoice,webRec}));
   return
  }
  if(capture)e.preventDefault();
  haptic?.('voice');
  const cap=window.Capacitor;
  const native=cap?.isNativePlatform?.()?cap.Plugins?.SpeechRecognition:null;
  if(native){
   void startNative(press(e,capture,{native}),native);
   return
  }
  const Recognition=window.SpeechRecognition||window.webkitSpeechRecognition;
  if(!Recognition){fallback('浏览器不支持语音识别，可用键盘听写');return}
  let rec;
  try{rec=new Recognition()}catch{fallback('语音不可用，可用键盘听写');return}
  const s=press(e,capture,{rec});
  rec.lang='zh-CN';rec.interimResults=true;rec.continuous=true;
  rec.onresult=event=>{
   // Web Speech repeats earlier final segments when revising the interim suffix.
   const words=Array.from(event.results,r=>r[0].transcript).join('').trim();
   applyWords(s,words)
  };
  rec.onend=()=>finish(s,false);
  rec.onerror=event=>{
   if(current!==s)return;
   finish(s,true);
   if(event.error==='aborted')return;
   fallback(['not-allowed','service-not-allowed'].includes(event.error)?
    '麦克风权限未开启，可用键盘听写':'语音识别不可用，可用键盘听写')
  };
  try{
   // Stay inside the user gesture on WebKit.
   rec.start()
  }catch{finish(s,true);fallback('无法启动语音，可用键盘听写')}
 }
 function delivered(text){
  const s=current;
  if(!s||!text||s.base!==text)return;
  const owned=draft.value===s.last;
  const suffix=s.last.startsWith(text)?s.last.slice(text.length):s.last;
  s.base='';
  s.last=suffix;
  if(owned)draft.value=suffix
 }
 function move(e){
  const s=current;
  if(!s||s.id!==e.pointerId||s.stopped||s.fromY==null)return;
  const dy=pointerY(e)-s.fromY;
  if(!Number.isFinite(dy))return;
  // A small dead band prevents haptic chatter at the threshold.
  const next=dy<(s.cancelling?-49:-56);
  if(s.cancelling!==next){s.cancelling=next;haptic?.('tick')}
 }
 function interrupt(e){
  const s=current;
  if(!s||s.id!==e.pointerId||s.stopped)return;
  s.cancelling=true;
  abort(s)
 }
 function stop(e){
  const s=current;
  if(!s||s.id!==e.pointerId||s.stopped)return;
  move(e);
  if(s.cancelling){abort(s);notice('已取消本次语音');return}
  s.stopped=true;
  button.setAttribute('aria-pressed','false');
  haptic?.('tap');
  if(s.clip){
   if(performance.now()-s.at<180){abort(s);return}
   if(!s.started){
    if(!s.starting)finish(s,true);
    return
   }
   onTranscribing?.(true);
   stopClip(s);
   return
  }
  if(!s.heard&&performance.now()-s.at<180){abort(s);return}
  if(s.native){
   if(!s.started){
    if(!s.starting)finish(s,true);
    return
   }
   // Native legacy recognition allows two seconds for its final result.
   s.timer=setTimeout(()=>abort(s),3000);
   void s.native.stop().catch(()=>{if(current===s)abort(s)}).finally(()=>{s.started=false;finish(s,false)});
   return
  }
  // Some engines never emit end after an interrupted audio session.
  s.timer=setTimeout(()=>abort(s),1800);
  try{s.rec.stop()}catch{abort(s)}
 }
 button.onpointerdown=e=>start(e,true);
 button.onpointermove=move;
 button.onpointerup=stop;
 button.onpointercancel=button.onlostpointercapture=interrupt;
 button.oncontextmenu=e=>e.preventDefault();
 button.onkeydown=e=>{if(!e.repeat&&(e.key===' '||e.key==='Enter'))start(e,true)};
 button.onkeyup=e=>{if(e.key===' '||e.key==='Enter')stop(e)};
 function cancel(){
  if(!current)return;
  if(!current.stopped)current.cancelling=true;
  abort(current)
 }
 draft.addEventListener('input',cancel,{signal});
 window.addEventListener('blur',cancel,{signal});
 window.addEventListener('pagehide',cancel,{signal});
 window.addEventListener('pointerup',stop,{signal});
 window.addEventListener('pointercancel',interrupt,{signal});
 globalThis.document?.addEventListener?.('visibilitychange',()=>{if(globalThis.document.hidden)cancel()},{signal});
 signal.addEventListener('abort',cancel,{once:true});
 // Do not hold the sling hostage while WebKit finalizes a stopped session.
 // A new gesture commits the text on screen and detaches late results.
 return {
  held:()=>!!current&&!current.stopped,
  cancelling:()=>!!current?.cancelling,
  active:()=>!!current||restoring,
  commit:pointerId=>{
   if(current?.stopped)cancel();
   else if(pointerId!=null&&current&&current.id!=null&&current.id!==pointerId)cancel()
  },
  cancel,
  begin:e=>start(e,false),
  move,interrupt,
  end:stop,
  delivered
 }
}
