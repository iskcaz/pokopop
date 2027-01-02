import { describe,it,expect } from 'vitest';
import type { AgentTask } from '@vpad/protocol';
import {
  actionFor,aliasStore,brandBadge,clearsDraft,messageTargets,partitionAgents,pickPendingApproval,profile,resolveAgentStatus,resolveDropZone,seats,successor,
  deskState,deskDozing,DESK_NAP_SECONDS,leaveDesk,restTask,sentToDesk,settleAgent,takeSeat,trustedDeviceDisplayName
} from './pokedeck-state.js';

describe('PokoPop',()=>{
  it('uses platform-specific fallback labels for trusted devices',()=>{
    expect(trustedDeviceDisplayName(undefined,'android_app')).toBe('Android App');
    expect(trustedDeviceDisplayName(undefined,'ios_app')).toBe('iPhone App');
    expect(trustedDeviceDisplayName('Pixel 9','android_app')).toBe('Pixel 9');
  });
  it('keeps exact brand identities across shared portraits and unknown applications',()=>{
    const names=['ChatGPT','Codex','Gemini','Antigravity','iTerm2','Terminal','终端','Unknown'];
    expect(new Set(names.map(n=>profile(n).brand)).size).toBe(names.length);
    expect(profile('Codex').art).toBe(profile('ChatGPT').art);
    expect(profile('WorkBuddy').chat).toBe(false);
    expect(profile('__proto__').generic).toBe(true);
  });
  it('gives common brands distinct text-only badges and hashes unknown colors stably',()=>{
    const names=['Antigravity','Gemini','ChatGPT','Codex','Claude','DeepSeek','豆包','WorkBuddy','Grok','Kimi','Qwen','GLM','Cursor','Terminal'];
    const badges=names.map(brandBadge);
    expect(new Set(badges.map(b=>b.label)).size).toBe(names.length);
    expect(new Set(badges.map(b=>b.color)).size).toBe(names.length);
    expect(brandBadge('A private runner')).toEqual(brandBadge('A private runner'));
    expect(brandBadge('A private runner').label).toBe('AP');
  });
  it('persists a renamed transient chat only under its matching brand and unique successor',()=>{
    const values=new Map<string,string>();
    const storage={getItem:(k:string)=>values.get(k)??null,setItem:(k:string,v:string)=>values.set(k,v)};
    const names=aliasStore(storage);
    names.set('Codex','new:x','界面评审');
    names.set('ChatGPT','new:x','光学');
    const tasks=['old','actual'].map(taskId=>({taskId} as AgentTask));
    expect(successor([],tasks)).toBeUndefined();
    const real=successor(['old'],tasks)!;
    names.inherit('Codex','new:x',real.taskId);
    const fresh=aliasStore(storage);
    expect(fresh.get('Codex','actual')).toBe('界面评审');
    expect(fresh.get('ChatGPT','new:x')).toBe('光学');
    expect(fresh.get('Codex','new:x')).toBeUndefined();
  });
  it('schedules six awake agents, honors focus and excludes even busy sleepers',()=>{
    const all=Array.from({length:12},(_,i)=>({i,state:['wait','work','idle','wait'][i]??'idle',recent:i,seated:i<4,sleeping:i===3}));
    expect(seats(all).map(a=>a.i)).toEqual([0,1,2,11,10,9]);
    expect(seats(all,all[4]).map(a=>a.i)).toEqual([0,1,2,11,10,4]);
    expect(seats(all,all[3])).not.toContain(all[3]);
  });
  it('locks the full seated team in table order, even after the confetti ends',()=>{
    const people=['idle','work','wait','done','idle','nap'].map((state,i)=>({state,seated:i<4,completedBadge:i===0}));
    const team=people.slice(0,4).reverse();
    expect(messageTargets(people,team)).toEqual(team);
    expect(messageTargets(people)).toEqual(people.slice(0,4));
    expect(messageTargets(people.slice(4),team)).toEqual([]);
    const sleeper={seated:true,sleeping:true};
    expect(messageTargets([...people.slice(4),sleeper])).toEqual(people.slice(4));
    expect(messageTargets([sleeper])).toEqual([]);
    expect(messageTargets([])).toEqual([]);
  });
  it('takes an idle seat without faking work, dozes after ten minutes and wakes on aim',()=>{
    const a=deskState();
    takeSeat(a,20);
    resolveAgentStatus(a,'idle',30);
    expect(a).toMatchObject({state:'idle',seated:true,seatedSince:20,sentWork:false,completedBadge:false});
    expect(DESK_NAP_SECONDS).toBe(600);
    expect(deskDozing(a,620)).toBe(false);
    expect(deskDozing(a,621)).toBe(true);
    expect(messageTargets([deskState(),a])).toEqual([a]);
    expect(deskDozing(a,621,true)).toBe(false);
    leaveDesk(a,622);
    expect(a).toMatchObject({state:'idle',seated:false});
    expect(deskDozing(a,900)).toBe(false);
  });
  it.each(['work','wait'] as const)('celebrates %s → idle once and keeps the desk until explicit rest',state=>{
    const a=deskState();
    expect(resolveAgentStatus(a,state,1).enteredWait).toBe(state==='wait');
    expect(resolveAgentStatus(a,state,2).enteredWait).toBe(false);
    expect(a.seated).toBe(true);
    expect(resolveAgentStatus(a,'idle',3).completed).toBe(true);
    expect(a).toMatchObject({state:'done',seated:true,completedBadge:true});
    expect(resolveAgentStatus(a,'idle',4).completed).toBe(false);
    expect(settleAgent(a,4)).toBe(false);
    expect(settleAgent(a,6)).toBe(true);
    resolveAgentStatus(a,'idle',7);
    expect(a).toMatchObject({state:'idle',seated:true,completedBadge:true});
    expect(deskDozing(a,700)).toBe(false);
    expect(messageTargets([deskState(),a])).toEqual([a]);
    leaveDesk(a,710,true);
    expect(a).toMatchObject({state:'nap',seated:false,completedBadge:false});
    settleAgent(a,720);
    expect(a).toMatchObject({state:'idle',seated:false});
  });
  it('clears a completion on a new message or new host task, including during confetti',()=>{
    const a=deskState();
    resolveAgentStatus(a,'work',0);resolveAgentStatus(a,'idle',1);
    sentToDesk(a,'chat',2,true);
    expect(a).toMatchObject({state:'work',seated:true,completedBadge:false});
    resolveAgentStatus(a,'work',3);resolveAgentStatus(a,'idle',4);
    resolveAgentStatus(a,'wait',5);
    expect(a).toMatchObject({state:'wait',seated:true,completedBadge:false});
    expect(settleAgent(a,12)).toBe(false);
  });
  it('keeps entertainment local and only interrupts active targets',()=>{
    expect(actionFor('toy','waiting')).toBeNull();
    expect(actionFor('rest','idle')).toBeNull();
    expect(actionFor('rest','busy')).toBe('interrupt');
    expect(actionFor('rest','waiting')).toBe('interrupt');
    expect(actionFor('quick','idle')).toBe('send');
  });
  it('only clears an unchanged body after success, including edit then undo',()=>{
    for(const kind of ['toy','quick','rest','escape','create'] as const)
      expect(clearsDraft(kind,true,'a','a',1,1)).toBe(false);
    expect(clearsDraft('body',false,'a','a',1,1)).toBe(false);
    expect(clearsDraft('body',true,'a','a',1,3)).toBe(false);
    expect(clearsDraft('body',true,'a','a',1,1)).toBe(true);
  });
  it('seats on send and respects the seven second grace only for submitted work',()=>{
    const a=deskState();
    sentToDesk(a,'chat',1,false);
    expect(a).toMatchObject({seated:true,state:'idle',sentWork:false});
    sentToDesk(a,'chat',2,true);
    resolveAgentStatus(a,'idle',5);
    expect(a).toMatchObject({state:'work',sentWork:true});
    resolveAgentStatus(a,'idle',10,false);
    expect(a.sentWork).toBe(true);
    resolveAgentStatus(a,'idle',11);
    expect(a).toMatchObject({state:'idle',sentWork:false,seated:true,completedBadge:false,seatedSince:11});
  });
  it('rests locally when idle or done and only interrupts the correct active or sent task',()=>{
    const draft={taskId:'other',status:'idle'} as AgentTask;
    const task={taskId:'chat',status:'idle'} as AgentTask;
    const a={...deskState(),tasks:[draft,task],id:draft.taskId};
    takeSeat(a,2);
    expect(restTask(a)).toBeUndefined();
    sentToDesk(a,task.taskId,3,true);
    expect(restTask(a)).toBe(task);
    task.status='busy';resolveAgentStatus(a,'work',4);
    expect(restTask(a)).toBe(task);
    task.status='waiting';resolveAgentStatus(a,'wait',5);
    expect(restTask(a)).toBe(task);
    task.status='idle';resolveAgentStatus(a,'idle',6);
    expect(restTask(a)).toBeUndefined();
    settleAgent(a,10);
    expect(restTask(a)).toBeUndefined();
    resolveAgentStatus(a,'work',11);
    a.interrupted=true;leaveDesk(a,12,true);
    expect(resolveAgentStatus(a,'idle',13).completed).toBe(false);
    expect(a).toMatchObject({seated:false,state:'nap',completedBadge:false});
  });
  it('lets a sleeping agent knock for real approval and keeps it out of the room afterwards',()=>{
    const t={status:'waiting',pendingApproval:{summary:'确认'}} as AgentTask;
    const a={...deskState(),sleeping:true,recent:3,tasks:[t]};
    resolveAgentStatus(a,'wait',2);
    expect(seats([a])).toEqual([]);
    expect(pickPendingApproval([a])?.task).toBe(t);
    delete t.pendingApproval;
    expect(pickPendingApproval([a])).toBeNull();
    resolveAgentStatus(a,'work',4);
    expect(seats([a])).toEqual([]);
  });
  it('routes approve/reject actions and selects preferred pending approval while ignoring plain new: waiting tasks',()=>{
    expect(actionFor('approve','waiting')).toBe('approve');
    expect(actionFor('reject','waiting')).toBe('reject');
    const a={brand:'Antigravity',tasks:[{taskId:'new:ag',agentBrand:'Antigravity',title:'新会话',sourceType:'desktop',status:'waiting',autoSubmitDefault:true,updatedAt:2} as AgentTask]};
    const b={brand:'Codex',tasks:[{taskId:'t1',agentBrand:'Codex',title:'检查',sourceType:'desktop',status:'waiting',pendingApproval:{summary:'运行测试',approveLabel:'允许',rejectLabel:'拒绝'},autoSubmitDefault:true,updatedAt:1} as AgentTask]};
    const c={brand:'WorkBuddy',tasks:[{taskId:'t2',agentBrand:'WorkBuddy',title:'审批',sourceType:'desktop',status:'waiting',pendingApproval:{summary:'继续',approveLabel:'同意',rejectLabel:'拒绝'},autoSubmitDefault:true,updatedAt:3} as AgentTask]};
    expect(pickPendingApproval([a,b,c],a)?.agent).toBe(b);
    expect(pickPendingApproval([a,b,c],c)?.agent).toBe(c);
    expect(pickPendingApproval([a])).toBeNull();
  });
  it('partitions awake and sleeping agents while preserving order in each group',()=>{
    const list=[
      {brand:'豆包',sleeping:false},
      {brand:'ChatGPT',sleeping:true},
      {brand:'终端',sleeping:true},
      {brand:'Antigravity',sleeping:false},
      {brand:'WorkBuddy',sleeping:true},
    ];
    const {awake,asleep}=partitionAgents(list);
    expect(awake.map(a=>a.brand)).toEqual(['豆包','Antigravity']);
    expect(asleep.map(a=>a.brand)).toEqual(['ChatGPT','终端','WorkBuddy']);
  });
  it('keeps the entire picker roster through zero sleepers, all asleep and waking again',()=>{
    const agents=Array.from({length:12},(_,i)=>({i,sleeping:false,seated:false}));
    expect(partitionAgents(agents)).toEqual({awake:agents,asleep:[]});
    for(const a of agents)a.sleeping=true;
    expect(partitionAgents(agents)).toEqual({awake:[],asleep:agents});
    expect(messageTargets(agents)).toEqual([]);
    const last=agents.at(-1)!;
    last.sleeping=false;
    expect(partitionAgents(agents)).toEqual({awake:[last],asleep:agents.slice(0,-1)});
    expect(messageTargets(agents)).toEqual([last]);
  });
  it('resolves sofa vs desk drop zones explicitly by actor without global hold state',()=>{
    const slots: readonly (readonly [number, number])[]=[[80,209],[162,206],[325,251]];
    const a={x:195,y:440,place:-1};
    const b={x:80,y:209,place:0};
    // Dropping on the sofa (y < 334) chooses the nearest vacant sofa slot (slot 1, since b holds slot 0)
    expect(resolveDropZone({x:117,y:205},a,[a],slots,[a,b])).toBe(1);
    // Dropping in the desk area (y >= 334) seats at desk (-1)
    expect(resolveDropZone({x:195,y:420},a,[a],slots,[a,b])).toBe(-1);
    // Dropping right next to another seated desk teammate seats at desk (-1)
    const c={x:140,y:360,place:-1};
    expect(resolveDropZone({x:145,y:320},a,[a,c],slots,[a,b,c])).toBe(-1);
  });
});
