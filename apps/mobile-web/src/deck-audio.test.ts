import {afterEach,describe,expect,it,vi} from 'vitest';
import {deckAudio} from './deck-audio.js';

function setup(){
 const doc=new EventTarget(),controller=new AbortController();
 const connect=vi.fn(target=>target);
 const param=()=>({value:0,setValueAtTime:vi.fn(),linearRampToValueAtTime:vi.fn(),exponentialRampToValueAtTime:vi.fn()});
 const master={gain:param(),connect:vi.fn(target=>target)};
 const compressor={threshold:param(),knee:param(),ratio:param(),attack:param(),release:param(),connect:vi.fn(target=>target)};
 const ctx={
  state:'interrupted',currentTime:0,sampleRate:48000,destination:{},
  resume:vi.fn(async()=>{}),close:vi.fn(async()=>{}),
  createGain:vi.fn(()=>({gain:param(),connect})).mockReturnValueOnce(master),
  createDynamicsCompressor:()=>compressor,
  createBufferSource:()=>({connect,start:vi.fn()}),
  createBuffer:vi.fn((_:number,n:number)=>({getChannelData:()=>new Float32Array(n)})),
  createOscillator:vi.fn(()=>({frequency:param(),connect,start:vi.fn(),stop:vi.fn()}))
 };
 vi.stubGlobal('document',doc);
 vi.stubGlobal('window',{AudioContext:class {constructor(){return ctx}}});
 const enabled=vi.fn(()=>true),recording=vi.fn(()=>false);
 const deck=deckAudio({enabled,recording,signal:controller.signal});
 return {ctx,master,compressor,deck,controller,enabled,recording,gesture:(name:string)=>doc.dispatchEvent(new Event(name))};
}
afterEach(()=>vi.unstubAllGlobals());

describe('deck audio',()=>{
 it('retries WebKit unlock on all gestures and releases the graph on unmount',()=>{
  const {ctx,deck,controller,gesture,enabled,recording}=setup();
  enabled.mockReturnValue(false);gesture('pointerdown');expect(deck.audio()).toBeUndefined();
  enabled.mockReturnValue(true);
  for(const name of ['pointerdown','touchend','click'])gesture(name);
  expect(ctx.resume).toHaveBeenCalledTimes(3);
  expect(ctx.createBuffer).toHaveBeenCalledTimes(3);
  expect(ctx.createBuffer).toHaveBeenCalledWith(1,1,48000);
  recording.mockReturnValue(true);gesture('click');deck.play('wait');
  expect(ctx.resume).toHaveBeenCalledTimes(3);expect(ctx.createOscillator).not.toHaveBeenCalled();
  recording.mockReturnValue(false);deck.unlock();expect(ctx.resume).toHaveBeenCalledTimes(4);
  controller.abort();gesture('click');expect(ctx.close).toHaveBeenCalledOnce();expect(ctx.resume).toHaveBeenCalledTimes(4);
 });
 it('shares a compressed output and coalesces simultaneous completion chimes',()=>{
  const {ctx,deck,gesture,master,compressor}=setup();
  ctx.state='running';gesture('click');
  expect(master.gain.value).toBeGreaterThanOrEqual(.2);
  expect(master.gain.value).toBeLessThanOrEqual(.28);
  expect(master.connect).toHaveBeenCalledWith(compressor);
  expect(compressor.connect).toHaveBeenCalledWith(ctx.destination);
  for(const kind of ['tap','pluck','bounce','launch','delivered','delivered','rest','wait'])deck.play(kind);
  expect(ctx.createOscillator).toHaveBeenCalledTimes(14);
  for(const {value} of ctx.createOscillator.mock.results){
   expect(value.start).toHaveBeenCalledOnce();
   expect(value.stop).toHaveBeenCalledOnce()
  }
 });
});
