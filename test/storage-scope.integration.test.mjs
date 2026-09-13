import test from 'node:test';
import assert from 'node:assert/strict';
import { createPoolFromEnvironment } from '../src/storage/connection.mjs';
import { migrate } from '../src/storage/migrations.mjs';
import { createMysqlStore } from '../src/storage/store.mjs';

const enabled=Boolean(process.env.BRIDGE_TEST_PASSWORD);
const refs=Object.fromEntries(['host','port','user','password','database'].map(key=>[`${key}Env`,`BRIDGE_TEST_${key.toUpperCase()}`]));

test('execution scope isolates admission, steering, ownership and bounded passive context',{skip:!enabled,timeout:30000},async()=>{
  const pool=createPoolFromEnvironment(refs);await migrate(pool);
  let clock=2_000_000;const store=await createMysqlStore({pool,now:()=>clock});
  const base={kind:'agent',connectionId:'scope',conversationId:'chat',payload:{text:'x'}};
  try{
    const human=await store.enqueueJob({...base,idempotencyKey:'human'});
    const alpha=await store.enqueueJob({...base,executionScope:'system:alpha',idempotencyKey:'alpha'});
    const beta=await store.enqueueJob({...base,executionScope:'system:beta',idempotencyKey:'beta'});
    await assert.rejects(store.enqueueJob({...base,executionScope:'system:beta',idempotencyKey:'alpha'}),{code:'job_conflict'});
    const claimed=await store.claimJobs({kind:'agent',owner:'worker',leaseMs:5000,limit:10});
    const byId=new Map(claimed.map(row=>[row.id,row]));
    let humanAttempt;
    for(const [job,thread] of [[human,'thread-human'],[alpha,'thread-alpha'],[beta,'thread-beta']]){
      const row=byId.get(job.id);const attempt=await store.beginAgentAttempt({id:row.id,leaseToken:row.leaseToken,agentId:'codex'});
      await store.bindAgentAttempt({id:row.id,leaseToken:row.leaseToken,expectedGeneration:attempt.generation,nativeThreadId:thread,nativeTurnId:`turn-${thread}`});
      if(job.id===human.id)humanAttempt={...attempt,nativeThreadId:thread,nativeTurnId:`turn-${thread}`};
    }
    assert.equal((await store.getSession({connectionId:'scope',conversationId:'chat',agentId:'codex'})).nativeThreadId,'thread-human');
    assert.equal((await store.getSession({connectionId:'scope',conversationId:'chat',executionScope:'system:alpha',agentId:'codex'})).nativeThreadId,'thread-alpha');
    await assert.rejects(store.setSession({connectionId:'scope',conversationId:'other',executionScope:'system:other',agentId:'codex',expectedGeneration:0,nativeThreadId:'thread-alpha'}),{code:'thread_scope_conflict'});

    const guidance=await store.enqueueJob({...base,executionScope:'system:alpha',idempotencyKey:'guidance'});
    const [guidanceClaim]=await store.claimJobs({kind:'agent',owner:'guide',leaseMs:5000,limit:1});
    assert.equal(guidanceClaim.id,guidance.id);
    const steer=await store.beginSteerAttempt({id:guidance.id,leaseToken:guidanceClaim.leaseToken,agentId:'codex'});
    assert.equal(steer.targetRunId,alpha.id);

    const inbound={connectionId:'scope',conversationId:'chat',eventType:'message.received',payload:{},policyVersion:'v',passiveContext:true,hooks:[]};
    const rows=[];
    for(let index=0;index<12;index++) rows.push(await store.acceptInbound({...inbound,eventKey:`ctx-${index}`,messageId:`m-${index}`,occurredAt:clock-1000+index}));
    await store.acceptInbound({...inbound,eventKey:'future',messageId:'future',occurredAt:clock+1});
    const context=await store.readPassiveContext({connectionId:'scope',conversationId:'chat',fromOccurredAt:clock-1000,throughOccurredAt:clock,excludeMessageId:'m-11',limit:10});
    assert.deepEqual(context.map(row=>row.messageId),Array.from({length:10},(_,index)=>`m-${index+1}`));
    assert.deepEqual(await store.readPassiveContext({connectionId:'scope',conversationId:'chat',fromOccurredAt:clock+1,throughOccurredAt:clock,limit:10}),[]);
    const selected=context.filter((_,index)=>index%2===0);
    const consume={connectionId:'scope',conversationId:'chat',runId:human.id,leaseToken:byId.get(human.id).leaseToken,
      generation:humanAttempt.generation,nativeThreadId:humanAttempt.nativeThreadId,nativeTurnId:humanAttempt.nativeTurnId,sequences:selected.map(row=>Number(row.sequence))};
    await assert.rejects(store.consumePassiveContext({...consume,leaseToken:'00000000-0000-0000-0000-000000000000'}),{code:'context_fence_conflict'});
    await assert.rejects(store.consumePassiveContext({...consume,generation:String(Number(humanAttempt.generation)+1)}),{code:'context_fence_conflict'});
    assert.equal((await store.consumePassiveContext(consume)).consumed,5);
    const remaining=await store.readPassiveContext({connectionId:'scope',conversationId:'chat',fromOccurredAt:clock-1000,throughOccurredAt:clock,excludeMessageId:'m-11',limit:10});
    assert.ok(selected.every(used=>remaining.every(row=>row.sequence!==used.sequence)));
    assert.deepEqual(await store.readPassiveContext({connectionId:'scope',conversationId:'chat',executionScope:'system:alpha',fromOccurredAt:0,throughOccurredAt:clock,limit:10}),[]);
    await store.retryJob({id:human.id,leaseToken:byId.get(human.id).leaseToken,terminal:true,errorCode:'test_terminal'});
    const late=await store.acceptInbound({...inbound,eventKey:'ctx-late',messageId:'m-late',occurredAt:clock});
    await assert.rejects(store.consumePassiveContext({...consume,sequences:[Number(late.sequence)]}),{code:'context_fence_conflict'});
  }finally{await store.close();}
});
