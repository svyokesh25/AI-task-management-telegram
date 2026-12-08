@'
CREATE TABLE IF NOT EXISTS processed_updates (
    update_id INTEGER PRIMARY KEY,
    chat_id TEXT NOT NULL,
    processed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS user_settings (
    chat_id TEXT PRIMARY KEY,
    timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
    morning_summary_enabled INTEGER NOT NULL DEFAULT 1,
    morning_summary_time TEXT NOT NULL DEFAULT '07:00',
    daily_planner_enabled INTEGER NOT NULL DEFAULT 1,
    daily_planner_time TEXT NOT NULL DEFAULT '23:00',
    weekly_report_enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS recurring_tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL,
    title TEXT NOT NULL,
    recurrence_type TEXT NOT NULL,
    recurrence_days TEXT,
    scheduled_time TEXT NOT NULL,
    start_date TEXT NOT NULL,
    end_date TEXT,
    next_run_at TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS goals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT,
    target_date TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS notification_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL,
    task_id INTEGER,
    notification_type TEXT NOT NULL,
    dedupe_key TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    scheduled_at TEXT,
    sent_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE tasks ADD COLUMN recurrence_id INTEGER;
ALTER TABLE tasks ADD COLUMN completed_at TEXT;

CREATE INDEX IF NOT EXISTS idx_conversations_chat_id
ON conversations(chat_id, id DESC);

CREATE INDEX IF NOT EXISTS idx_tasks_chat_status
ON tasks(chat_id, status);

CREATE INDEX IF NOT EXISTS idx_tasks_due_reminders
ON tasks(status, reminder_sent, scheduled_at);

CREATE INDEX IF NOT EXISTS idx_memory_chat
ON user_memory(chat_id);

CREATE INDEX IF NOT EXISTS idx_recurring_due
ON recurring_tasks(active, next_run_at);

CREATE INDEX IF NOT EXISTS idx_notifications_status
ON notification_log(status, scheduled_at);

CREATE INDEX IF NOT EXISTS idx_goals_chat_status
ON goals(chat_id, status);
'@ | Set-Content -Encoding utf8 .\migrations\0002_assistant_foundation.sql