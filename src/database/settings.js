import {
  DEFAULT_REMINDER_LEAD_MINUTES,
  DEFAULT_TASK_DURATION_MINUTES,
  TIME_ZONE
} from "../config.js";
import { validateDurationMinutes, validateHHMM } from "../security/validation.js";
import { runExec, runQueryFirst } from "./db.js";

export async function getOrCreateUserSettings(db, chatId) {
  const id = String(chatId);
  const nowIso = new Date().toISOString();

  await runExec(
    db,
    `INSERT OR IGNORE INTO user_settings (chat_id, timezone, created_at, updated_at)
     VALUES (?, ?, ?, ?)`,
    [id, TIME_ZONE, nowIso, nowIso]
  );

  const row = await runQueryFirst(
    db,
    `SELECT * FROM user_settings WHERE chat_id = ?`,
    [id]
  );

  return {
    chat_id: id,
    timezone: row?.timezone || TIME_ZONE,
    morning_summary_enabled: row?.morning_summary_enabled ?? 1,
    morning_summary_time: row?.morning_summary_time || "07:00",
    daily_planner_enabled: row?.daily_planner_enabled ?? 1,
    daily_planner_time: row?.daily_planner_time || "23:00",
    weekly_report_enabled: row?.weekly_report_enabled ?? 1,
    reminder_lead_minutes: row?.reminder_lead_minutes ?? DEFAULT_REMINDER_LEAD_MINUTES,
    default_task_duration_minutes:
      row?.default_task_duration_minutes ?? DEFAULT_TASK_DURATION_MINUTES,
    follow_up_enabled: row?.follow_up_enabled ?? 1,
    weekly_report_day: row?.weekly_report_day ?? 0,
    weekly_report_time: row?.weekly_report_time || "20:00",
    morning_summary_last_sent_date: row?.morning_summary_last_sent_date || null,
    weekly_report_last_sent_week: row?.weekly_report_last_sent_week || null
  };
}

export async function updateUserSettings(db, chatId, updates) {
  const current = await getOrCreateUserSettings(db, chatId);
  const nowIso = new Date().toISOString();

  const morningEnabled =
    updates.morning_summary_enabled !== undefined
      ? (updates.morning_summary_enabled ? 1 : 0)
      : current.morning_summary_enabled;

  const morningTime =
    updates.morning_summary_time !== undefined
      ? validateHHMM(updates.morning_summary_time) || current.morning_summary_time
      : current.morning_summary_time;

  const plannerEnabled =
    updates.daily_planner_enabled !== undefined
      ? (updates.daily_planner_enabled ? 1 : 0)
      : current.daily_planner_enabled;

  const plannerTime =
    updates.daily_planner_time !== undefined
      ? validateHHMM(updates.daily_planner_time) || current.daily_planner_time
      : current.daily_planner_time;

  const weeklyEnabled =
    updates.weekly_report_enabled !== undefined
      ? (updates.weekly_report_enabled ? 1 : 0)
      : current.weekly_report_enabled;

  const weeklyDay =
    updates.weekly_report_day !== undefined &&
    Number.isInteger(Number(updates.weekly_report_day)) &&
    Number(updates.weekly_report_day) >= 0 &&
    Number(updates.weekly_report_day) <= 6
      ? Number(updates.weekly_report_day)
      : current.weekly_report_day;

  const weeklyTime =
    updates.weekly_report_time !== undefined
      ? validateHHMM(updates.weekly_report_time) || current.weekly_report_time
      : current.weekly_report_time;

  const leadMinutes =
    updates.reminder_lead_minutes !== undefined
      ? Math.min(Math.max(Math.round(Number(updates.reminder_lead_minutes) || 0), 0), 180)
      : current.reminder_lead_minutes;

  const defaultDuration =
    updates.default_task_duration_minutes !== undefined
      ? validateDurationMinutes(
          updates.default_task_duration_minutes,
          current.default_task_duration_minutes
        )
      : current.default_task_duration_minutes;

  const followUpEnabled =
    updates.follow_up_enabled !== undefined
      ? (updates.follow_up_enabled ? 1 : 0)
      : current.follow_up_enabled;

  await runExec(
    db,
    `UPDATE user_settings
     SET morning_summary_enabled = ?,
         morning_summary_time = ?,
         daily_planner_enabled = ?,
         daily_planner_time = ?,
         weekly_report_enabled = ?,
         weekly_report_day = ?,
         weekly_report_time = ?,
         reminder_lead_minutes = ?,
         default_task_duration_minutes = ?,
         follow_up_enabled = ?,
         updated_at = ?
     WHERE chat_id = ?`,
    [
      morningEnabled,
      morningTime,
      plannerEnabled,
      plannerTime,
      weeklyEnabled,
      weeklyDay,
      weeklyTime,
      leadMinutes,
      defaultDuration,
      followUpEnabled,
      nowIso,
      String(chatId)
    ]
  );

  return await getOrCreateUserSettings(db, chatId);
}

export async function markMorningSummarySent(db, chatId, dateStr) {
  const nowIso = new Date().toISOString();
  await runExec(
    db,
    `UPDATE user_settings
     SET morning_summary_last_sent_date = ?, updated_at = ?
     WHERE chat_id = ?`,
    [dateStr, nowIso, String(chatId)]
  );
}

export async function markWeeklyReportSent(db, chatId, weekKey) {
  const nowIso = new Date().toISOString();
  await runExec(
    db,
    `UPDATE user_settings
     SET weekly_report_last_sent_week = ?, updated_at = ?
     WHERE chat_id = ?`,
    [weekKey, nowIso, String(chatId)]
  );
}
