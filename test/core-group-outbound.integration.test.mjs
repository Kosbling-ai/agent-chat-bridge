import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,readFile,readdir,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createPoolFromEnvironment } from '../src/storage/connection.mjs';
import { migrate } from '../src/storage/migrations.mjs';
import { createMysqlStore } from '../src/storage/store.mjs';
import { createRuntime } from '../src/core/runtime.mjs';
import { createApi } from '../src/core/api.mjs';
import { createOutboundMedia } from '../src/channels/feishu/outbound-media.mjs';

const refs=Object.fromEntries(['host','port','user','password','database'].map(key=>[`${key}Env`,`BRIDGE_TEST_${key.toUpperCase()}`]));
async function eventually(read,predicate){const end=Date.now()+10000;while(Date.now()<end){const value=await read();if(predicate(value))return value;await new Promise(resolve=>setTimeout(resolve,30));}throw new Error('group_outbound_timeout');}

test('allowed group keeps manual and namespaced system artifacts isolated through confirmed delivery',{skip:!process.env.BRIDGE_TEST_PASSWORD,timeout:30000},async()=>{
  const workspace=await mkdtemp(join(tmpdir(),'bridge-group-output-'));const pool=createPoolFromEnvironment(refs);
  let store,runtime,output;const prompts=new Map(),uploads=[],sends=[];let turn=0,holdNext=false,steerPrompt;
  const config={feishu:{connectionId:'group-output',botOpenId:'bot',outboundGroupChatIds:['group']},routing:{version:'1',privateUserIds:[],groups:[{conversationId:'group',trigger:'all',passiveContext:true}]},auth:{clients:[{id:'scheduler',conversationIds:['group'],admin:false}]},hooks:[]};
  const chat={replyMessage:async()=>({message_id:'reply'}),uploadImage:async()=>{throw new Error('unexpected_image')},
    async uploadFile(input){uploads.push(input);return{file_key:`file-${uploads.length}`}},async sendMessage(input){sends.push(input);return{message_id:`message-${sends.length}`}}};
  const codex={status:()=>({state:'ready'}),async startThread(){return{thread:{id:`thread-${turn+1}`}}},async resumeThread({threadId}){return{thread:{id:threadId}}},
    async startTurn({threadId,clientUserMessageId,input}){turn++;const prompt=input[0].text;prompts.set(clientUserMessageId,prompt);
      if(prompt.includes('blocked no output')){assert.doesNotMatch(prompt,/回发文件目录：|回发文件发布约定/);const completed={id:`turn-${turn}`,status:'completed',items:[{type:'agentMessage',text:'done'}]};await runtime.notification({method:'turn/completed',params:{threadId,turn:completed}});return{turn:{id:completed.id,status:'inProgress'}};}
      const match=/回发文件目录：([^\n]+)/.exec(prompt);assert(match,'authorized group/system prompt must expose its managed directory');
      assert.match(prompt,/回答结束后不得继续/);await writeFile(join(match[1],`artifact-${clientUserMessageId}.pdf`),Buffer.from(clientUserMessageId));
      const completed={id:`turn-${turn}`,status:'completed',items:[{type:'agentMessage',text:'done'}]};
      if(holdNext){holdNext=false;return{turn:{id:completed.id,status:'inProgress'}};}
      await runtime.notification({method:'turn/completed',params:{threadId,turn:completed}});return{turn:{id:completed.id,status:'inProgress'}};},
    async steerTurn({expectedTurnId,input}){steerPrompt=input[0].text;return{turnId:expectedTurnId}},
    async readThread(){return{thread:{turns:[]}}}};
  try{
    await migrate(pool);store=await createMysqlStore({pool});output=await createOutboundMedia({workspace,outboxDir:join(workspace,'outbox'),spoolDir:join(workspace,'spool'),chat});
    runtime=createRuntime({config,store,codex,chat,outbound:output,workspace});runtime.start();
    const event={schemaVersion:1,channel:'feishu',connectionId:'group-output',source:'live',type:'message.received',eventKey:'manual',eventId:'manual',messageId:'manual',revision:'',occurredAt:Date.now(),conversationId:'group',conversationType:'group',actor:{type:'user',openId:'human'},message:{kind:'text',parsedContent:{text:'manual'},content:'{"text":"manual"}',mentions:[]}};
    const manual=await runtime.ingest(event);
    const token='synthetic-long-token-for-group-output';const api=createApi({config,store,chat,tokens:{scheduler:token}});
    const call=namespace=>api(Object.assign(Readable.from([Buffer.from(JSON.stringify({conversationId:'group',idempotencyKey:namespace,text:`system ${namespace}`,executionNamespace:namespace}))]),{method:'POST',url:'/v1/runs',headers:{authorization:`Bearer ${token}`}}));
    const alpha=await call('alpha'),beta=await call('beta');const runIds=[manual.agentJobId,alpha.body.id,beta.body.id];
    const rows=await eventually(async()=>{const [items]=await pool.query("SELECT job_id,status,payload FROM bridge_outbox WHERE kind='artifact_send' ORDER BY job_id");return items;},items=>items.length===3&&items.every(item=>item.status==='sent'));
    assert.deepEqual(new Set(rows.map(row=>row.job_id)),new Set(runIds));assert.equal(uploads.length,3);
    const artifactSends=sends.filter(item=>item.kind==='file');assert.equal(artifactSends.length,3);assert(artifactSends.every(item=>item.conversationId==='group'));
    const directories=runIds.map(id=>/回发文件目录：([^\n]+)/.exec(prompts.get(id))[1]);assert.equal(new Set(directories).size,3);
    const manifests=await Promise.all((await readdir(join(workspace,'spool'))).map(async entry=>JSON.parse(await readFile(join(workspace,'spool',entry,'manifest.json'),'utf8'))));
    for(const row of rows){const payload=typeof row.payload==='string'?JSON.parse(row.payload):row.payload;const manifest=manifests.find(item=>JSON.parse(item.identity).at(-1)===row.job_id);assert(manifest);assert.equal(manifest.artifacts.length,1);assert.equal(payload.scope.conversationId,'group');}
    for(const id of runIds){const job=await store.getJob({id});assert.equal(job.status,'succeeded');assert.equal(job.result.artifactCount,1);}
    const followup=await runtime.ingest({...event,eventKey:'followup',eventId:'followup',messageId:'followup',message:{...event.message,parsedContent:{text:'followup'},content:'{"text":"followup"}'}});
    await eventually(async()=>{const [[row]]=await pool.query("SELECT status FROM bridge_outbox WHERE job_id=? AND kind='artifact_send'",[followup.agentJobId]);return row;},row=>row?.status==='sent');
    assert.match(prompts.get(followup.agentJobId),/回发文件目录：/,'group follow-up prompt keeps the output contract');
    holdNext=true;const active=await runtime.ingest({...event,eventKey:'active',eventId:'active',messageId:'active'});
    await eventually(()=>store.getSession({connectionId:'group-output',conversationId:'group',agentId:'codex'}),row=>row?.activeRunId===active.agentJobId);
    await runtime.ingest({...event,eventKey:'guidance',eventId:'guidance',messageId:'guidance',message:{...event.message,parsedContent:{text:'guidance'},content:'{"text":"guidance"}'}});
    await eventually(async()=>steerPrompt,value=>Boolean(value));assert.match(steerPrompt,/回发文件目录：/);assert.match(steerPrompt,/回答结束后不得继续/);
    config.routing.groups.push({conversationId:'blocked-group',trigger:'all',passiveContext:false});config.feishu.outboundGroupChatIds=[];
    const blocked=await runtime.ingest({...event,conversationId:'blocked-group',eventKey:'blocked',eventId:'blocked',messageId:'blocked',message:{...event.message,parsedContent:{text:'blocked no output'},content:'{"text":"blocked no output"}'}});
    await eventually(()=>store.getJob({id:blocked.agentJobId}),row=>row.status==='succeeded');
    const [[blockedArtifacts]]=await pool.query("SELECT COUNT(*) AS total FROM bridge_outbox WHERE job_id=? AND kind IN ('artifact_upload','artifact_send')",[blocked.agentJobId]);assert.equal(Number(blockedArtifacts.total),0);
  }finally{await runtime?.stop();if(store)await store.close();else await pool.end();await rm(workspace,{recursive:true,force:true});}
});
