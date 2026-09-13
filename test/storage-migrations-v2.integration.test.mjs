import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createPoolFromEnvironment } from '../src/storage/connection.mjs';
import { migrate, assertSchemaCurrent } from '../src/storage/migrations.mjs';
import { createMysqlStore } from '../src/storage/store.mjs';

const enabled=Boolean(process.env.BRIDGE_TEST_PASSWORD);
const refs=Object.fromEntries(['host','port','user','password','database'].map(key=>[`${key}Env`,`BRIDGE_TEST_${key.toUpperCase()}`]));
const ledger=`CREATE TABLE bridge_schema_migrations (version INT UNSIGNED PRIMARY KEY,checksum CHAR(64) CHARACTER SET ascii NOT NULL,applied_at BIGINT UNSIGNED NOT NULL) ENGINE=InnoDB`;

async function legacy(pool){
  const sql=await readFile(new URL('../src/storage/migrations/001-initial.sql',import.meta.url),'utf8');
  await pool.query(ledger);
  for(const statement of sql.split(';').map(value=>value.trim()).filter(Boolean))await pool.query(statement);
  await pool.execute('INSERT INTO bridge_schema_migrations VALUES (1,?,?)',[createHash('sha256').update(sql).digest('hex'),Date.now()]);
}
function databasePool(name){
  return createPoolFromEnvironment(refs,{...process.env,BRIDGE_TEST_DATABASE:name});
}

test('002 upgrades legacy rows, resumes partial DDL and refuses active writers or ledger drift',{skip:!enabled,timeout:30000},async()=>{
  const root=createPoolFromEnvironment(refs);
  await legacy(root);
  const id=randomUUID();
  await root.execute(`INSERT INTO bridge_jobs (id,kind,connection_id,conversation_id,hook_id,idempotency_key,payload_hash,payload,next_attempt_at,created_at,updated_at)
    VALUES (?,'agent','legacy','chat','','legacy',?,'{}',1,1,1)`,[id,createHash('sha256').update('{}').digest('hex')]);
  await root.execute(`INSERT INTO bridge_sessions (connection_id,conversation_id,agent_id,generation,native_thread_id,active_run_id,updated_at)
    VALUES ('legacy','chat','codex',7,'legacy-thread',?,1)`,[id]);
  assert.equal((await migrate(root)).version,2);
  const [[job]]=await root.execute('SELECT execution_scope FROM bridge_jobs WHERE id=?',[id]);
  const [[session]]=await root.execute("SELECT execution_scope,generation,native_thread_id,active_run_id FROM bridge_sessions WHERE connection_id='legacy'");
  assert.equal(job.execution_scope,'');assert.deepEqual({...session,generation:Number(session.generation)},{execution_scope:'',generation:7,native_thread_id:'legacy-thread',active_run_id:id});
  assert.deepEqual(await assertSchemaCurrent(root),{version:2});
  const store=await createMysqlStore({pool:root});
  await assert.rejects(migrate(root),{code:'migration_writer_busy'});
  await store.close();

  const admin=databasePool(process.env.BRIDGE_TEST_DATABASE);
  await admin.query('CREATE DATABASE bridge_partial CHARACTER SET utf8mb4 COLLATE utf8mb4_bin');
  const partial=databasePool('bridge_partial');await legacy(partial);
  const v2=await readFile(new URL('../src/storage/migrations/002-execution-scope.sql',import.meta.url),'utf8');
  for(const statement of v2.split(';').map(value=>value.trim()).filter(Boolean).slice(0,5))await partial.query(statement);
  assert.equal((await migrate(partial)).applied,true);assert.deepEqual(await assertSchemaCurrent(partial),{version:2});await partial.end();

  await admin.query('CREATE DATABASE bridge_drift CHARACTER SET utf8mb4 COLLATE utf8mb4_bin');
  const drift=databasePool('bridge_drift');await legacy(drift);await drift.execute("UPDATE bridge_schema_migrations SET checksum=? WHERE version=1",['0'.repeat(64)]);
  await assert.rejects(migrate(drift),{code:'schema_version_mismatch'});await drift.end();await admin.end();
});
