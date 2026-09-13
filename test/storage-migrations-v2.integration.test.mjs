import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { createPoolFromEnvironment } from '../src/storage/connection.mjs';
import { migrate, assertSchemaCurrent } from '../src/storage/migrations.mjs';
import { createMysqlStore } from '../src/storage/store.mjs';
import { createApi } from '../src/core/api.mjs';

const enabled=Boolean(process.env.BRIDGE_TEST_PASSWORD);
const refs=Object.fromEntries(['host','port','user','password','database'].map(key=>[`${key}Env`,`BRIDGE_TEST_${key.toUpperCase()}`]));
const ledger=`CREATE TABLE bridge_schema_migrations (version INT UNSIGNED PRIMARY KEY,checksum CHAR(64) CHARACTER SET ascii NOT NULL,applied_at BIGINT UNSIGNED NOT NULL) ENGINE=InnoDB`;
const testPools=new Set();

async function legacy(pool){
  const sql=await readFile(new URL('../src/storage/migrations/001-initial.sql',import.meta.url),'utf8');
  await pool.query(ledger);
  for(const statement of sql.split(';').map(value=>value.trim()).filter(Boolean))await pool.query(statement);
  await pool.execute('INSERT INTO bridge_schema_migrations VALUES (1,?,?)',[createHash('sha256').update(sql).digest('hex'),Date.now()]);
}
function databasePool(name){
  const pool=createPoolFromEnvironment(refs,{...process.env,BRIDGE_TEST_DATABASE:name});
  testPools.add(pool);return pool;
}
function canonical(value){return Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;}
const payloadHash=value=>createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');

async function createDatabase(admin,name){
  await admin.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
  const pool=databasePool(name);await legacy(pool);return pool;
}
async function assertRejectedWithoutLedger(pool){
  await assert.rejects(migrate(pool),{code:'schema_definition_mismatch'});
  const [[row]]=await pool.query('SELECT COUNT(*) AS total FROM bridge_schema_migrations WHERE version=2');
  assert.equal(Number(row.total),0);
}

test('002 upgrades legacy rows, resumes every DDL boundary and rejects wrong definitions',{skip:!enabled,timeout:60000},async()=>{
  const root=createPoolFromEnvironment(refs);
  testPools.add(root);
  let rootClosed=false,store;
  try {
  await legacy(root);
  const id=randomUUID();
  const apiId=randomUUID(),oldPayload={text:'legacy api task',source:'api',callerId:'tester'};
  await root.execute(`INSERT INTO bridge_jobs (id,kind,connection_id,conversation_id,hook_id,idempotency_key,payload_hash,payload,next_attempt_at,created_at,updated_at)
    VALUES (?,'agent','legacy','chat','','legacy',?,'{}',1,1,1)`,[id,createHash('sha256').update('{}').digest('hex')]);
  await root.execute(`INSERT INTO bridge_sessions (connection_id,conversation_id,agent_id,generation,native_thread_id,active_run_id,updated_at)
    VALUES ('legacy','chat','codex',7,'legacy-thread',?,1)`,[id]);
  await root.execute(`INSERT INTO bridge_jobs (id,kind,connection_id,conversation_id,hook_id,idempotency_key,payload_hash,payload,next_attempt_at,created_at,updated_at)
    VALUES (?,'agent','legacy','chat','','api:tester:daily',?,?,1,1,1)`,[apiId,payloadHash({conversationId:'chat',payload:oldPayload}),JSON.stringify(oldPayload)]);
  assert.equal((await migrate(root)).version,2);
  const [[job]]=await root.execute('SELECT execution_scope FROM bridge_jobs WHERE id=?',[id]);
  const [[session]]=await root.execute("SELECT execution_scope,generation,native_thread_id,active_run_id FROM bridge_sessions WHERE connection_id='legacy'");
  assert.equal(job.execution_scope,'');assert.deepEqual({...session,generation:Number(session.generation)},{execution_scope:'',generation:7,native_thread_id:'legacy-thread',active_run_id:id});
  assert.deepEqual(await assertSchemaCurrent(root),{version:2});
  store=await createMysqlStore({pool:root});
  const token='synthetic-long-token-for-migration-test';
  const api=createApi({config:{feishu:{connectionId:'legacy'},routing:{groups:[{conversationId:'chat'}]},auth:{clients:[{id:'tester',conversationIds:['chat']}]}},store,chat:{},tokens:{tester:token}});
  const request=executionNamespace=>Object.assign(Readable.from([Buffer.from(JSON.stringify({conversationId:'chat',idempotencyKey:'daily',text:'legacy api task',...(executionNamespace?{executionNamespace}:{})}))]),{method:'POST',url:'/v1/runs',headers:{authorization:`Bearer ${token}`}});
  assert.deepEqual(await api(request()),{status:202,body:{id:apiId,duplicate:true}});
  await assert.rejects(api(request('new-namespace')),{code:'job_conflict'});
  await assert.rejects(migrate(root),{code:'migration_writer_busy'});
  await store.close();rootClosed=true;

  const admin=databasePool(process.env.BRIDGE_TEST_DATABASE);
  const v2=await readFile(new URL('../src/storage/migrations/002-execution-scope.sql',import.meta.url),'utf8');
  const statements=v2.split(';').map(value=>value.trim()).filter(Boolean);
  for(let interruptedAfter=0;interruptedAfter<=statements.length;interruptedAfter++){
    const partial=await createDatabase(admin,`bridge_partial_${interruptedAfter}`);
    for(const statement of statements.slice(0,interruptedAfter))await partial.query(statement);
    assert.equal((await migrate(partial)).applied,true);
    assert.deepEqual(await assertSchemaCurrent(partial),{version:2});await partial.end();
  }

  const badScope=await createDatabase(admin,'bridge_bad_scope');
  await badScope.query("ALTER TABLE bridge_jobs ADD COLUMN execution_scope VARCHAR(64) NOT NULL DEFAULT '' AFTER conversation_id");
  await assertRejectedWithoutLedger(badScope);await badScope.end();

  const badGenerated=await createDatabase(admin,'bridge_bad_generated');
  for(const statement of statements.slice(0,12))await badGenerated.query(statement);
  await badGenerated.query(`ALTER TABLE bridge_session_rotations ADD COLUMN rotation_identity BINARY(32) GENERATED ALWAYS AS
    (UNHEX(SHA2(CONCAT(connection_id,'0',conversation_id,'0',execution_scope,'0',agent_id,'0',idempotency_key),256))) STORED`);
  await assertRejectedWithoutLedger(badGenerated);await badGenerated.end();

  const badUnique=await createDatabase(admin,'bridge_bad_unique');
  for(const statement of statements)await badUnique.query(statement);
  await badUnique.query('ALTER TABLE bridge_stop_intents DROP INDEX stop_exact_turn, ADD KEY stop_exact_turn (run_id,generation,native_turn_id)');
  await assertRejectedWithoutLedger(badUnique);await badUnique.end();

  const badDefault=await createDatabase(admin,'bridge_bad_default');
  for(const statement of statements)await badDefault.query(statement);
  await badDefault.query('ALTER TABLE bridge_feedback ALTER COLUMN work_pending SET DEFAULT 0');
  await assertRejectedWithoutLedger(badDefault);await badDefault.end();

  const badEngine=await createDatabase(admin,'bridge_bad_engine');
  for(const statement of statements)await badEngine.query(statement);
  await badEngine.query('ALTER TABLE bridge_stop_intents DROP INDEX stop_exact_turn, ENGINE=MyISAM');
  await badEngine.query('ALTER TABLE bridge_stop_intents ADD UNIQUE KEY stop_exact_turn (run_id,generation,native_turn_id(100))');
  await assertRejectedWithoutLedger(badEngine);await badEngine.end();

  await admin.query('CREATE DATABASE bridge_drift CHARACTER SET utf8mb4 COLLATE utf8mb4_bin');
  const drift=databasePool('bridge_drift');await legacy(drift);await drift.execute("UPDATE bridge_schema_migrations SET checksum=? WHERE version=1",['0'.repeat(64)]);
  await assert.rejects(migrate(drift),{code:'schema_version_mismatch'});await drift.end();await admin.end();
  } finally {
    if(!rootClosed&&store)await store.close();
    await Promise.allSettled([...testPools].map(pool=>pool.end()));testPools.clear();
  }
});
