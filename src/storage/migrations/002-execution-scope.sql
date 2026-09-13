ALTER TABLE bridge_jobs ADD COLUMN execution_scope VARCHAR(128) NOT NULL DEFAULT '' AFTER conversation_id;
ALTER TABLE bridge_outbox ADD COLUMN execution_scope VARCHAR(128) NOT NULL DEFAULT '' AFTER conversation_id;
ALTER TABLE bridge_sessions ADD COLUMN execution_scope VARCHAR(128) NOT NULL DEFAULT '' AFTER conversation_id;
ALTER TABLE bridge_attempts ADD COLUMN execution_scope VARCHAR(128) NOT NULL DEFAULT '' AFTER conversation_id;
ALTER TABLE bridge_thread_owners ADD COLUMN execution_scope VARCHAR(128) NOT NULL DEFAULT '' AFTER conversation_id;
ALTER TABLE bridge_recoveries ADD COLUMN execution_scope VARCHAR(128) NOT NULL DEFAULT '' AFTER conversation_id;
ALTER TABLE bridge_session_rotations ADD COLUMN execution_scope VARCHAR(128) NOT NULL DEFAULT '' AFTER conversation_id;
ALTER TABLE bridge_steering ADD COLUMN execution_scope VARCHAR(128) NOT NULL DEFAULT '' AFTER conversation_id;
ALTER TABLE bridge_registration_scopes ADD COLUMN execution_scope VARCHAR(128) NOT NULL DEFAULT '' AFTER conversation_id;

ALTER TABLE bridge_sessions DROP PRIMARY KEY, ADD PRIMARY KEY (connection_id,conversation_id,execution_scope,agent_id);
ALTER TABLE bridge_sessions ADD KEY sessions_active (connection_id,agent_id,active_run_id);
ALTER TABLE bridge_registration_scopes DROP PRIMARY KEY, ADD PRIMARY KEY (connection_id,conversation_id,execution_scope);
ALTER TABLE bridge_session_rotations ADD COLUMN rotation_identity BINARY(32) GENERATED ALWAYS AS
  (UNHEX(SHA2(CONCAT(connection_id,'\0',conversation_id,'\0',execution_scope,'\0',agent_id,'\0',idempotency_key),256))) STORED;
ALTER TABLE bridge_session_rotations DROP INDEX rotation_idempotency, ADD UNIQUE KEY rotation_idempotency (rotation_identity);
ALTER TABLE bridge_steering DROP INDEX steering_scope, ADD KEY steering_scope (connection_id,conversation_id,execution_scope,agent_id,status,guidance_job_id);
ALTER TABLE bridge_inbox DROP INDEX inbox_context, ADD KEY inbox_context (connection_id,conversation_id,passive_context,context_run_id,occurred_at,sequence);

CREATE TABLE bridge_feedback (
  run_id CHAR(36) CHARACTER SET ascii NOT NULL PRIMARY KEY,
  connection_id VARCHAR(128) NOT NULL,
  conversation_id VARCHAR(255) NOT NULL,
  execution_scope VARCHAR(128) NOT NULL DEFAULT '',
  app_id VARCHAR(128) NOT NULL,
  input_message_id VARCHAR(255) NULL,
  requester_open_id VARCHAR(255) NULL,
  generation BIGINT UNSIGNED NULL,
  native_thread_id VARCHAR(255) NULL,
  native_turn_id VARCHAR(255) NULL,
  `cursor` BIGINT UNSIGNED NOT NULL DEFAULT 0,
  version BIGINT UNSIGNED NOT NULL DEFAULT 0,
  projection JSON NOT NULL,
  projection_version BIGINT UNSIGNED NOT NULL DEFAULT 0,
  delivered_projection_version BIGINT UNSIGNED NOT NULL DEFAULT 0,
  desired_status VARCHAR(32) NOT NULL DEFAULT 'running',
  answer MEDIUMTEXT NULL,
  card_message_id VARCHAR(255) NULL,
  reaction_id VARCHAR(255) NULL,
  card_tail_id CHAR(36) CHARACTER SET ascii NULL,
  typing_tail_id CHAR(36) CHARACTER SET ascii NULL,
  typing_completion VARCHAR(16) NOT NULL DEFAULT 'none',
  delivery VARCHAR(32) NOT NULL DEFAULT 'card',
  completion VARCHAR(32) NOT NULL DEFAULT 'pending',
  work_pending BOOLEAN NOT NULL DEFAULT TRUE,
  next_poll_at BIGINT UNSIGNED NOT NULL,
  created_at BIGINT UNSIGNED NOT NULL,
  updated_at BIGINT UNSIGNED NOT NULL,
  KEY feedback_poll (connection_id,work_pending,next_poll_at,run_id),
  KEY feedback_scope (connection_id,conversation_id,execution_scope,completion,run_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE bridge_stop_intents (
  id CHAR(36) CHARACTER SET ascii NOT NULL PRIMARY KEY,
  run_id CHAR(36) CHARACTER SET ascii NOT NULL,
  generation BIGINT UNSIGNED NOT NULL,
  native_thread_id VARCHAR(255) NOT NULL,
  native_turn_id VARCHAR(255) NOT NULL,
  requester_open_id VARCHAR(255) NULL,
  card_message_id VARCHAR(255) NULL,
  source VARCHAR(32) NOT NULL DEFAULT 'user_callback',
  reason VARCHAR(64) NOT NULL DEFAULT 'user_requested',
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  error_code VARCHAR(64) NULL,
  lease_token CHAR(36) CHARACTER SET ascii NULL,
  lease_expires_at BIGINT UNSIGNED NULL,
  created_at BIGINT UNSIGNED NOT NULL,
  updated_at BIGINT UNSIGNED NOT NULL,
  UNIQUE KEY stop_exact_turn (run_id,generation,native_turn_id),
  KEY stop_claim (status,created_at,id),
  KEY stop_lease (status,lease_expires_at,id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
