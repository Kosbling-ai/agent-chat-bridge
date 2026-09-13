import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { withConnection } from './connection.mjs';
import { StoreError } from './errors.mjs';

const migrations = await Promise.all([
  [1, './migrations/001-initial.sql'],
  [2, './migrations/002-execution-scope.sql'],
].map(async ([version, path]) => {
  const sql = await readFile(new URL(path, import.meta.url), 'utf8');
  return { version, sql, checksum: createHash('sha256').update(sql).digest('hex') };
}));
const LEDGER = `CREATE TABLE IF NOT EXISTS bridge_schema_migrations (
  version INT UNSIGNED PRIMARY KEY, checksum CHAR(64) CHARACTER SET ascii NOT NULL,
  applied_at BIGINT UNSIGNED NOT NULL
) ENGINE=InnoDB`;

export async function assertSchemaCurrent(pool) {
  return withConnection(pool, async (connection) => {
    let rows;
    try { [rows] = await connection.query('SELECT version, checksum FROM bridge_schema_migrations ORDER BY version'); }
    catch (error) {
      if (error.code === 'ER_NO_SUCH_TABLE') throw new StoreError('schema_migration_required');
      throw error;
    }
    if (rows.length !== migrations.length || rows.some((row, index) => Number(row.version) !== migrations[index].version || row.checksum !== migrations[index].checksum)) throw new StoreError('schema_version_mismatch');
    return { version: migrations.at(-1).version };
  });
}

const restartable = new Set(['ER_DUP_FIELDNAME','ER_DUP_KEYNAME','ER_TABLE_EXISTS_ERROR','ER_CANT_DROP_FIELD_OR_KEY','ER_MULTIPLE_PRI_KEY']);
async function verifyV2(connection) {
  const [columns] = await connection.query(`SELECT TABLE_NAME AS table_name,COLUMN_NAME AS column_name,COLUMN_TYPE AS column_type,
    IS_NULLABLE AS is_nullable,COLUMN_DEFAULT AS column_default,CHARACTER_SET_NAME AS character_set_name
    FROM information_schema.columns WHERE table_schema=DATABASE() AND (
      (column_name='execution_scope' AND table_name IN ('bridge_jobs','bridge_outbox','bridge_sessions','bridge_attempts','bridge_thread_owners','bridge_recoveries','bridge_session_rotations','bridge_steering','bridge_registration_scopes'))
      OR table_name IN ('bridge_feedback','bridge_stop_intents'))`);
  const scopes = columns.filter(row => row.column_name === 'execution_scope');
  if (scopes.length !== 10 || scopes.some(row => row.column_type !== 'varchar(128)' || row.is_nullable !== 'NO' || row.column_default !== '')) throw new StoreError('schema_definition_mismatch');
  const [indexes] = await connection.query(`SELECT TABLE_NAME AS table_name,INDEX_NAME AS index_name,NON_UNIQUE AS non_unique,
    GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS columns_list
    FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name IN
      ('bridge_sessions','bridge_registration_scopes','bridge_session_rotations','bridge_steering','bridge_inbox','bridge_feedback','bridge_stop_intents')
    GROUP BY table_name,index_name,non_unique`);
  const expected = new Map([
    ['bridge_sessions:PRIMARY','connection_id,conversation_id,execution_scope,agent_id'],
    ['bridge_registration_scopes:PRIMARY','connection_id,conversation_id,execution_scope'],
    ['bridge_session_rotations:rotation_idempotency','rotation_identity'],
    ['bridge_steering:steering_scope','connection_id,conversation_id,execution_scope,agent_id,status,guidance_job_id'],
    ['bridge_inbox:inbox_context','connection_id,conversation_id,passive_context,context_run_id,occurred_at,sequence'],
    ['bridge_feedback:feedback_poll','completion,next_poll_at,run_id'],
    ['bridge_stop_intents:stop_exact_turn','run_id,generation,native_turn_id'],
  ]);
  for (const [key, value] of expected) {
    const row = indexes.find(item => `${item.table_name}:${item.index_name}` === key);
    if (!row || row.columns_list !== value) throw new StoreError('schema_definition_mismatch');
  }
}

export async function migrate(pool) {
  // Explicit DDL only. Initial statements are restartable CREATE IF NOT EXISTS;
  // MySQL DDL auto-commits, so never claim a migration-wide transaction.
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
          for (const statement of migration.sql.split(';').map((s) => s.trim()).filter(Boolean)) {
            try { await connection.query(statement); }
            catch (error) {
              if (migration.version !== 2 || !restartable.has(error.code)) throw error;
            }
          }
          if (migration.version === 2) await verifyV2(connection);
          await connection.execute('INSERT INTO bridge_schema_migrations (version, checksum, applied_at) VALUES (?, ?, ?)', [migration.version,migration.checksum,Date.now()]);
          applied = true;
        }
        if (versions.length === migrations.length) await verifyV2(connection);
        return { version: migrations.at(-1).version, applied };
      } finally {
        await connection.query('SELECT RELEASE_LOCK(?)', [writerLock]);
      }
    } finally {
      await connection.query('SELECT RELEASE_LOCK(?)', [lock]);
    }
  }, { timeoutMs: 30000 });
}
