-- Migration: 0003_assistant_features.sql
-- Purpose: Additive schema enhancements for Phases 3-7 (duration/conflicts, categories,
--          follow-ups, reminder backoff/retries, conversation state, dashboard auth).
-- Safety: Additive only; preserves all existing tables and rows.
-- Note: Do NOT re-run this migration on a database where it has already been applied,
--       because SQLite does not support ALTER TABLE ... ADD COLUMN IF NOT EXISTS.

-- 1. Tasks enhancements (duration, category, notes, cancellation, follow-ups)
ALTER TABLE tasks ADD COLUMN duration_minutes INTEGER NOT NULL DEFAULT 30;
ALTER TABLE tasks ADD COLUMN category TEXT;
ALTER TABLE tasks ADD COLUMN notes TEXT;
ALTER TABLE tasks ADD COLUMN cancelled_at TEXT;
ALTER TABLE tasks ADD COLUMN follow_up_status TEXT NOT NULL DEFAULT 'none';
ALTER TABLE tasks ADD COLUMN follow_up_sent_at TEXT;

CREATE INDEX IF NOT EXISTS idx_tasks_chat_scheduled
ON tasks(chat_id, scheduled_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_recurrence_unique
ON tasks(recurrence_id, scheduled_at)
WHERE recurrence_id IS NOT NULL AND scheduled_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_tasks_follow_up
ON tasks(status, follow_up_status, scheduled_at);

-- 2. Recurring tasks enhancements
ALTER TABLE recurring_tasks ADD COLUMN duration_minutes INTEGER NOT NULL DEFAULT 30;
ALTER TABLE recurring_tasks ADD COLUMN category TEXT;
ALTER TABLE recurring_tasks ADD COLUMN last_generated_date TEXT;

-- 3. User settings enhancements
ALTER TABLE user_settings ADD COLUMN reminder_lead_minutes INTEGER NOT NULL DEFAULT 10;
ALTER TABLE user_settings ADD COLUMN default_task_duration_minutes INTEGER NOT NULL DEFAULT 30;
ALTER TABLE user_settings ADD COLUMN follow_up_enabled INTEGER NOT NULL DEFAULT 1;
ALTER TABLE user_settings ADD COLUMN weekly_report_day INTEGER NOT NULL DEFAULT 0;
ALTER TABLE user_settings ADD COLUMN weekly_report_time TEXT NOT NULL DEFAULT '20:00';
ALTER TABLE user_settings ADD COLUMN morning_summary_last_sent_date TEXT;
ALTER TABLE user_settings ADD COLUMN weekly_report_last_sent_week TEXT;

-- 4. Notification log enhancements (retries, backoff, payload, claim tracking)
ALTER TABLE notification_log ADD COLUMN payload TEXT;
ALTER TABLE notification_log ADD COLUMN next_retry_at TEXT;
ALTER TABLE notification_log ADD COLUMN claimed_at TEXT;

CREATE INDEX IF NOT EXISTS idx_notifications_retry
ON notification_log(status, next_retry_at);

-- 5. Daily planner atomic claim tracking
ALTER TABLE daily_planner_log ADD COLUMN claimed_at TEXT;

-- 6. Conversation state for pending confirmations & follow-up replies
CREATE TABLE IF NOT EXISTS conversation_state (
    chat_id TEXT PRIMARY KEY,
    state_type TEXT NOT NULL,
    payload TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 7. Dashboard authentication (Telegram-verified login tokens & sessions)
CREATE TABLE IF NOT EXISTS dashboard_login_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS dashboard_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    last_used_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_dashboard_sessions_chat
ON dashboard_sessions(chat_id, revoked_at, expires_at);

-- ============================================================================
-- ROLLBACK / RECOVERY GUIDANCE (Manual only if reverting 0003)
-- ============================================================================
-- DROP INDEX IF EXISTS idx_dashboard_sessions_chat;
-- DROP TABLE IF EXISTS dashboard_sessions;
-- DROP TABLE IF EXISTS dashboard_login_tokens;
-- DROP TABLE IF EXISTS conversation_state;
-- DROP INDEX IF EXISTS idx_notifications_retry;
-- DROP INDEX IF EXISTS idx_tasks_follow_up;
-- DROP INDEX IF EXISTS idx_tasks_recurrence_unique;
-- DROP INDEX IF EXISTS idx_tasks_chat_scheduled;
-- Note: SQLite ALTER TABLE DROP COLUMN requires SQLite >= 3.35.0; only drop
-- newly added columns if no production rows depend on them.
