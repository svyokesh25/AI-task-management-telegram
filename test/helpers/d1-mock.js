import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const BASE_PRE_0003_SQL = `
CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  role TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS daily_planner_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  prompt_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  sent_at TEXT,
  UNIQUE(chat_id, prompt_date)
);

CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  title TEXT NOT NULL,
  scheduled_at TEXT,
  status TEXT DEFAULT 'pending',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  reminder_sent INTEGER NOT NULL DEFAULT 0,
  recurrence_id INTEGER,
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS user_memory (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  memory_key TEXT NOT NULL,
  memory_value TEXT NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(chat_id, memory_key)
);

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
`;

class D1PreparedStatementMock {
  constructor(sqliteDb, sql, bindings = []) {
    this.sqliteDb = sqliteDb;
    this.sql = sql;
    this.bindings = bindings;
  }

  bind(...args) {
    const normalized = args.map((v) => (v === undefined ? null : v));
    return new D1PreparedStatementMock(this.sqliteDb, this.sql, normalized);
  }

  async all() {
    const stmt = this.sqliteDb.prepare(this.sql);
    const trimmed = this.sql.trim().toUpperCase();
    if (trimmed.startsWith("SELECT") || trimmed.startsWith("PRAGMA") || /\bRETURNING\b/i.test(this.sql)) {
      const results = stmt.all(...this.bindings);
      return {
        results,
        success: true,
        meta: { changes: results.length }
      };
    }
    const info = stmt.run(...this.bindings);
    return {
      results: [],
      success: true,
      meta: {
        changes: Number(info.changes || 0),
        last_row_id: Number(info.lastInsertRowid || 0)
      }
    };
  }

  async first(colName = null) {
    const stmt = this.sqliteDb.prepare(this.sql);
    const row = stmt.get(...this.bindings);
    if (!row) return null;
    if (colName) return row[colName] ?? null;
    return row;
  }

  async run() {
    const stmt = this.sqliteDb.prepare(this.sql);
    const info = stmt.run(...this.bindings);
    return {
      results: [],
      success: true,
      meta: {
        changes: Number(info.changes || 0),
        last_row_id: Number(info.lastInsertRowid || 0)
      }
    };
  }
}

export function createTestD1Database() {
  const sqliteDb = new DatabaseSync(":memory:");
  sqliteDb.exec(BASE_PRE_0003_SQL);

  const migrationPath = path.resolve(
    process.cwd(),
    "migrations",
    "0003_assistant_features.sql"
  );
  const migrationSql = fs.readFileSync(migrationPath, "utf8");
  sqliteDb.exec(migrationSql);

  return {
    sqlite: sqliteDb,
    prepare(sql) {
      return new D1PreparedStatementMock(sqliteDb, sql);
    },
    async batch(statements) {
      const out = [];
      for (const stmt of statements) {
        out.push(await stmt.all());
      }
      return out;
    },
    async exec(sql) {
      sqliteDb.exec(sql);
      return { count: 1 };
    }
  };
}
