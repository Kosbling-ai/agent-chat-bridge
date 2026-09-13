import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { withConnection } from './connection.mjs';
import { StoreError } from './errors.mjs';

const migrations = await Promise.all([[1, './migrations/001-initial.sql'],[2, './migrations/002-execution-scope.sql']].map(async ([version, path]) => {
  const sql = await readFile(new URL(path, import.meta.url), 'utf8');
  return { version, sql, checksum: createHash('sha256').update(sql).digest('hex') };
}));
const LEDGER = `CREATE TABLE IF NOT EXISTS bridge_schema_migrations (
  version INT UNSIGNED PRIMARY KEY, checksum CHAR(64) CHARACTER SET ascii NOT NULL,
  applied_at BIGINT UNSIGNED NOT NULL
) ENGINE=InnoDB`;

const scopeTables = ['bridge_jobs','bridge_outbox','bridge_sessions','bridge_attempts','bridge_thread_owners',
  'bridge_recoveries','bridge_session_rotations','bridge_steering','bridge_registration_scopes'];
const varchar = (length, nullable = false, defaultValue = null) => ({ type: `varchar(${length})`, nullable, defaultValue,
  charset: 'utf8mb4', collation: 'utf8mb4_bin', extra: '', generation: '' });
const asciiChar = (length, nullable = false, defaultValue = null) => ({ type: `char(${length})`, nullable, defaultValue,
  charset: 'ascii', collation: 'ascii_general_ci', extra: '', generation: '' });
const scalar = (type, nullable = false, defaultValue = null) => ({ type, nullable, defaultValue, charset: null, collation: null, extra: '', generation: '' });
const scopeColumn = varchar(128, false, '');
const feedbackColumns = {
  run_id: asciiChar(36), connection_id: varchar(128), conversation_id: varchar(255), execution_scope: varchar(128, false, ''),
  app_id: varchar(128), input_message_id: varchar(255, true), requester_open_id: varchar(255, true), generation: scalar('bigint unsigned', true),
  native_thread_id: varchar(255, true), native_turn_id: varchar(255, true), cursor: scalar('bigint unsigned', false, '0'),
  version: scalar('bigint unsigned', false, '0'), projection: scalar('json'), projection_version: scalar('bigint unsigned', false, '0'),
  delivered_projection_version: scalar('bigint unsigned', false, '0'), desired_status: varchar(32, false, 'running'),
  answer: { ...varchar(1, true), type: 'mediumtext' }, card_message_id: varchar(255, true), reaction_id: varchar(255, true),
  card_tail_id: asciiChar(36, true), typing_tail_id: asciiChar(36, true), typing_completion: varchar(16, false, 'none'),
  delivery: varchar(32, false, 'card'), completion: varchar(32, false, 'pending'), work_pending: scalar('tinyint(1)', false, '1'),
  next_poll_at: scalar('bigint unsigned'), created_at: scalar('bigint unsigned'), updated_at: scalar('bigint unsigned'),
};
const stopColumns = {
  id: asciiChar(36), run_id: asciiChar(36), generation: scalar('bigint unsigned'), native_thread_id: varchar(255), native_turn_id: varchar(255),
  requester_open_id: varchar(255, true), card_message_id: varchar(255, true), source: varchar(32, false, 'user_callback'),
  reason: varchar(64, false, 'user_requested'), status: varchar(16, false, 'pending'), error_code: varchar(64, true),
  lease_token: asciiChar(36, true), lease_expires_at: scalar('bigint unsigned', true), created_at: scalar('bigint unsigned'), updated_at: scalar('bigint unsigned'),
};
const indexes = {
  'bridge_sessions:PRIMARY': [0,'connection_id,conversation_id,execution_scope,agent_id'],
  'bridge_sessions:sessions_active': [1,'connection_id,agent_id,active_run_id'],
  'bridge_registration_scopes:PRIMARY': [0,'connection_id,conversation_id,execution_scope'],
  'bridge_session_rotations:rotation_idempotency': [0,'rotation_identity'],
  'bridge_steering:steering_scope': [1,'connection_id,conversation_id,execution_scope,agent_id,status,guidance_job_id'],
  'bridge_inbox:inbox_context': [1,'connection_id,conversation_id,passive_context,context_run_id,occurred_at,sequence'],
  'bridge_feedback:PRIMARY': [0,'run_id'],
  'bridge_feedback:feedback_poll': [1,'connection_id,work_pending,next_poll_at,run_id'],
  'bridge_feedback:feedback_scope': [1,'connection_id,conversation_id,execution_scope,completion,run_id'],
  'bridge_stop_intents:PRIMARY': [0,'id'],
  'bridge_stop_intents:stop_exact_turn': [0,'run_id,generation,native_turn_id'],
  'bridge_stop_intents:stop_claim': [1,'status,created_at,id'],
  'bridge_stop_intents:stop_lease': [1,'status,lease_expires_at,id'],
};
const legacyIndexes = {
  'bridge_sessions:PRIMARY': [0,'connection_id,conversation_id,agent_id'],
  'bridge_registration_scopes:PRIMARY': [0,'connection_id,conversation_id'],
  'bridge_session_rotations:rotation_idempotency': [0,'connection_id,conversation_id,agent_id,idempotency_key'],
  'bridge_steering:steering_scope': [1,'connection_id,conversation_id,agent_id,status,guidance_job_id'],
  'bridge_inbox:inbox_context': [1,'connection_id,conversation_id,passive_context,context_run_id,sequence'],
};

function mismatch() { throw new StoreError('schema_definition_mismatch'); }
function normalized(value) { return value == null ? null : String(value).toLowerCase(); }
function sameColumn(actual, expected) {
  return actual && normalized(actual.column_type) === expected.type && actual.is_nullable === (expected.nullable ? 'YES' : 'NO')
    && actual.column_default === expected.defaultValue
    && normalized(actual.character_set_name) === expected.charset && normalized(actual.collation_name) === expected.collation
    && normalized(actual.extra) === expected.extra && normalized(actual.generation_expression ?? '') === expected.generation;
}
async function column(connection, table, name) {
  const [[row]] = await connection.execute(`SELECT COLUMN_TYPE AS column_type,IS_NULLABLE AS is_nullable,COLUMN_DEFAULT AS column_default,
    CHARACTER_SET_NAME AS character_set_name,COLLATION_NAME AS collation_name,EXTRA AS extra,GENERATION_EXPRESSION AS generation_expression
    FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=? AND column_name=?`, [table,name]);
  return row;
}
async function index(connection, table, name) {
  const [rows] = await connection.execute(`SELECT NON_UNIQUE AS non_unique,COLUMN_NAME AS column_name,SEQ_IN_INDEX AS sequence,
    SUB_PART AS sub_part,COLLATION AS collation FROM information_schema.statistics
    WHERE table_schema=DATABASE() AND table_name=? AND index_name=? ORDER BY SEQ_IN_INDEX`, [table,name]);
  if (!rows.length) return null;
  if (rows.some((row, position) => Number(row.sequence) !== position + 1 || row.sub_part != null || row.collation !== 'A')) mismatch();
  if (new Set(rows.map(row => Number(row.non_unique))).size !== 1) mismatch();
  return [Number(rows[0].non_unique),rows.map(row => row.column_name).join(',')];
}
function sameIndex(actual, expected) { return actual && actual[0] === expected[0] && actual[1] === expected[1]; }
async function tableExists(connection, table) {
  const [[row]] = await connection.execute(`SELECT COUNT(*) AS total FROM information_schema.tables
    WHERE table_schema=DATABASE() AND table_name=? AND table_type='BASE TABLE'`, [table]);
  return Number(row.total) === 1;
}
async function verifyColumns(connection, table, expected) {
  const [rows] = await connection.execute(`SELECT COLUMN_NAME AS column_name,COLUMN_TYPE AS column_type,IS_NULLABLE AS is_nullable,
    COLUMN_DEFAULT AS column_default,CHARACTER_SET_NAME AS character_set_name,COLLATION_NAME AS collation_name,EXTRA AS extra,
    GENERATION_EXPRESSION AS generation_expression FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=?`, [table]);
  if (rows.length !== Object.keys(expected).length) mismatch();
  for (const row of rows) if (!expected[row.column_name] || !sameColumn(row,expected[row.column_name])) mismatch();
}
async function verifyTable(connection, table, columns, keys) {
  const [[definition]] = await connection.execute(`SELECT ENGINE AS engine,TABLE_COLLATION AS table_collation FROM information_schema.tables
    WHERE table_schema=DATABASE() AND table_name=? AND table_type='BASE TABLE'`,[table]);
  if (!definition || normalized(definition.engine) !== 'innodb' || normalized(definition.table_collation) !== 'utf8mb4_bin') mismatch();
  await verifyColumns(connection,table,columns);
  const [all] = await connection.execute(`SELECT DISTINCT INDEX_NAME AS index_name FROM information_schema.statistics
    WHERE table_schema=DATABASE() AND table_name=?`, [table]);
  if (all.length !== Object.keys(keys).length) mismatch();
  for (const [name, expected] of Object.entries(keys)) if (!sameIndex(await index(connection,table,name),expected)) mismatch();
}
function generatedExpression(value) {
  return String(value ?? '').toLowerCase().replace(/`/g,'').replace(/_utf8mb4/g,'').replace(/\s+/g,'');
}
async function verifyRotationIdentity(connection) {
  const row = await column(connection,'bridge_session_rotations','rotation_identity');
  if (!row || normalized(row.column_type) !== 'binary(32)' || row.is_nullable !== 'YES' || row.column_default != null
      || row.character_set_name != null || row.collation_name != null || normalized(row.extra) !== 'stored generated'
      || generatedExpression(row.generation_expression) !== "unhex(sha2(concat(connection_id,\\'\\\\0\\',conversation_id,\\'\\\\0\\',execution_scope,\\'\\\\0\\',agent_id,\\'\\\\0\\',idempotency_key),256))") mismatch();
}

async function verifyV2(connection) {
  for (const table of scopeTables) if (!sameColumn(await column(connection,table,'execution_scope'),scopeColumn)) mismatch();
  await verifyRotationIdentity(connection);
  for (const [key, expected] of Object.entries(indexes)) {
    const separator = key.indexOf(':');
    if (!sameIndex(await index(connection,key.slice(0,separator),key.slice(separator + 1)),expected)) mismatch();
  }
  await verifyTable(connection,'bridge_feedback',feedbackColumns,Object.fromEntries(Object.entries(indexes)
    .filter(([key]) => key.startsWith('bridge_feedback:')).map(([key,value]) => [key.split(':')[1],value])));
  await verifyTable(connection,'bridge_stop_intents',stopColumns,Object.fromEntries(Object.entries(indexes)
    .filter(([key]) => key.startsWith('bridge_stop_intents:')).map(([key,value]) => [key.split(':')[1],value])));
}

async function stepState(connection, step) {
  if (step < scopeTables.length) {
    const row = await column(connection,scopeTables[step],'execution_scope');
    if (!row) return 'needed';
    if (sameColumn(row,scopeColumn)) return 'done';
    mismatch();
  }
  const transitions = { 9: ['bridge_sessions','PRIMARY'], 11: ['bridge_registration_scopes','PRIMARY'],
    13: ['bridge_session_rotations','rotation_idempotency'], 14: ['bridge_steering','steering_scope'], 15: ['bridge_inbox','inbox_context'] };
  if (transitions[step]) {
    const key = transitions[step]; const actual = await index(connection,...key); const id = key.join(':');
    if (sameIndex(actual,indexes[id])) return 'done';
    if (sameIndex(actual,legacyIndexes[id])) return 'needed';
    mismatch();
  }
  if (step === 10) {
    const actual = await index(connection,'bridge_sessions','sessions_active');
    if (!actual) return 'needed';
    if (sameIndex(actual,indexes['bridge_sessions:sessions_active'])) return 'done';
    mismatch();
  }
  if (step === 12) {
    const row = await column(connection,'bridge_session_rotations','rotation_identity');
    if (!row) return 'needed';
    await verifyRotationIdentity(connection); return 'done';
  }
  if (step === 16 || step === 17) {
    const table = step === 16 ? 'bridge_feedback' : 'bridge_stop_intents';
    if (!await tableExists(connection,table)) return 'needed';
    await verifyTable(connection,table,step === 16 ? feedbackColumns : stopColumns,Object.fromEntries(Object.entries(indexes)
      .filter(([key]) => key.startsWith(`${table}:`)).map(([key,value]) => [key.split(':')[1],value])));
    return 'done';
  }
  mismatch();
}

export async function assertSchemaCurrent(pool) {
  return withConnection(pool, async (connection) => {
    let rows;
    try { [rows] = await connection.query('SELECT version, checksum FROM bridge_schema_migrations ORDER BY version'); }
    catch (error) { if (error.code === 'ER_NO_SUCH_TABLE') throw new StoreError('schema_migration_required'); throw error; }
    if (rows.length !== migrations.length || rows.some((row, index) => Number(row.version) !== migrations[index].version || row.checksum !== migrations[index].checksum)) throw new StoreError('schema_version_mismatch');
    await verifyV2(connection);
    return { version: migrations.at(-1).version };
  });
}

export async function migrate(pool) {
  return withConnection(pool, async (connection) => {
    const [[identity]] = await connection.query('SELECT DATABASE() AS name');
    const lock = `bridge:migrate:${createHash('sha256').update(identity.name).digest('hex').slice(0, 40)}`;
    const [[row]] = await connection.query('SELECT GET_LOCK(?, 0) AS acquired', [lock]);
    if (Number(row.acquired) !== 1) throw new StoreError('migration_busy');
    try {
      await connection.query(LEDGER);
      const writerLock = `bridge:writer:${createHash('sha256').update(identity.name).digest('hex').slice(0, 40)}`;
      const [[writer]] = await connection.query('SELECT GET_LOCK(?, 0) AS acquired', [writerLock]);
      if (Number(writer.acquired) !== 1) throw new StoreError('migration_writer_busy');
      try {
        const [versions] = await connection.query('SELECT version, checksum FROM bridge_schema_migrations ORDER BY version');
        if (versions.some((row, index) => !migrations[index] || Number(row.version) !== migrations[index].version || row.checksum !== migrations[index].checksum)) throw new StoreError('schema_version_mismatch');
        let applied = false;
        for (const migration of migrations.slice(versions.length)) {
          const statements = migration.sql.split(';').map((s) => s.trim()).filter(Boolean);
          for (let step = 0; step < statements.length; step += 1) {
            if (migration.version === 2 && await stepState(connection,step) === 'done') continue;
            await connection.query(statements[step]);
            if (migration.version === 2 && await stepState(connection,step) !== 'done') mismatch();
          }
          if (migration.version === 2) await verifyV2(connection);
          await connection.execute('INSERT INTO bridge_schema_migrations (version, checksum, applied_at) VALUES (?, ?, ?)', [migration.version,migration.checksum,Date.now()]);
          applied = true;
        }
        if (versions.length === migrations.length) await verifyV2(connection);
        return { version: migrations.at(-1).version, applied };
      } finally { await connection.query('SELECT RELEASE_LOCK(?)', [writerLock]); }
    } finally { await connection.query('SELECT RELEASE_LOCK(?)', [lock]); }
  }, { timeoutMs: 30000 });
}
