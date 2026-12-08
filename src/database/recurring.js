import { DEFAULT_TASK_DURATION_MINUTES } from "../config.js";
import { sanitizeText, validateDurationMinutes } from "../security/validation.js";
import { runExec, runQueryAll, runQueryFirst } from "./db.js";

export async function createRecurringTask(db, {
  chatId,
  title,
  recurrenceType,
  recurrenceDays = null,
  scheduledTime,
  startDate,
  endDate = null,
  nextRunAt = null,
  durationMinutes = DEFAULT_TASK_DURATION_MINUTES,
  category = null
}) {
  const cleanTitle = sanitizeText(title, 300, false);
  const cleanDuration = validateDurationMinutes(
    durationMinutes,
    DEFAULT_TASK_DURATION_MINUTES
  );
  const cleanCategory = category
    ? sanitizeText(category, 60, false).toLowerCase()
    : null;
  const nowIso = new Date().toISOString();

  const res = await runExec(
    db,
    `INSERT INTO recurring_tasks (
       chat_id, title, recurrence_type, recurrence_days, scheduled_time,
       start_date, end_date, next_run_at, active, duration_minutes,
       category, created_at, updated_at
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
    [
      String(chatId),
      cleanTitle,
      recurrenceType,
      recurrenceDays,
      scheduledTime,
      startDate,
      endDate,
      nextRunAt,
      cleanDuration,
      cleanCategory,
      nowIso,
      nowIso
    ]
  );

  return await getRecurringTaskById(db, chatId, res.meta?.last_row_id);
}

export async function getRecurringTaskById(db, chatId, id) {
  return await runQueryFirst(
    db,
    `SELECT * FROM recurring_tasks WHERE id = ? AND chat_id = ?`,
    [id, String(chatId)]
  );
}

export async function listRecurringTasks(db, chatId, activeOnly = false) {
  const clause = activeOnly ? "AND active = 1" : "";
  return await runQueryAll(
    db,
    `SELECT * FROM recurring_tasks
     WHERE chat_id = ? ${clause}
     ORDER BY active DESC, id DESC`,
    [String(chatId)]
  );
}

export async function listDueRecurringTasks(db, nowIso) {
  return await runQueryAll(
    db,
    `SELECT * FROM recurring_tasks
     WHERE active = 1
       AND next_run_at IS NOT NULL
       AND next_run_at <= ?
     ORDER BY next_run_at ASC
     LIMIT 100`,
    [nowIso]
  );
}

export async function updateRecurringTaskSchedule(db, id, {
  nextRunAt,
  lastGeneratedDate,
  active = 1
}) {
  const nowIso = new Date().toISOString();
  await runExec(
    db,
    `UPDATE recurring_tasks
     SET next_run_at = ?,
         last_generated_date = COALESCE(?, last_generated_date),
         active = ?,
         updated_at = ?
     WHERE id = ?`,
    [nextRunAt, lastGeneratedDate, active ? 1 : 0, nowIso, id]
  );
}

export async function deactivateRecurringTask(db, chatId, id) {
  const nowIso = new Date().toISOString();
  const res = await runExec(
    db,
    `UPDATE recurring_tasks
     SET active = 0, updated_at = ?
     WHERE id = ? AND chat_id = ? AND active = 1`,
    [nowIso, id, String(chatId)]
  );
  return (res.meta?.changes || 0) > 0;
}

export async function updateRecurringTask(db, chatId, id, fields) {
  const existing = await getRecurringTaskById(db, chatId, id);
  if (!existing) return null;
  const nowIso = new Date().toISOString();

  await runExec(
    db,
    `UPDATE recurring_tasks
     SET title = ?,
         recurrence_type = ?,
         recurrence_days = ?,
         scheduled_time = ?,
         start_date = ?,
         end_date = ?,
         next_run_at = ?,
         active = ?,
         duration_minutes = ?,
         category = ?,
         updated_at = ?
     WHERE id = ? AND chat_id = ?`,
    [
      fields.title !== undefined ? sanitizeText(fields.title, 300, false) : existing.title,
      fields.recurrenceType !== undefined ? fields.recurrenceType : existing.recurrence_type,
      fields.recurrenceDays !== undefined ? fields.recurrenceDays : existing.recurrence_days,
      fields.scheduledTime !== undefined ? fields.scheduledTime : existing.scheduled_time,
      fields.startDate !== undefined ? fields.startDate : existing.start_date,
      fields.endDate !== undefined ? fields.endDate : existing.end_date,
      fields.nextRunAt !== undefined ? fields.nextRunAt : existing.next_run_at,
      fields.active !== undefined ? (fields.active ? 1 : 0) : existing.active,
      fields.durationMinutes !== undefined
        ? validateDurationMinutes(fields.durationMinutes, existing.duration_minutes)
        : existing.duration_minutes,
      fields.category !== undefined ? fields.category : existing.category,
      nowIso,
      id,
      String(chatId)
    ]
  );

  return await getRecurringTaskById(db, chatId, id);
}

export async function deleteRecurringTask(db, chatId, id) {
  const res = await runExec(
    db,
    `DELETE FROM recurring_tasks WHERE id = ? AND chat_id = ?`,
    [id, String(chatId)]
  );
  return (res.meta?.changes || 0) > 0;
}
