import { DEFAULT_TASK_DURATION_MINUTES } from "../config.js";
import { sanitizeText, validateDurationMinutes } from "../security/validation.js";
import { getISTDayRangeUTC } from "../utils/timezone.js";
import { runExec, runQueryAll, runQueryFirst } from "./db.js";

export async function createTask(db, {
  chatId,
  title,
  scheduledAt = null,
  durationMinutes = DEFAULT_TASK_DURATION_MINUTES,
  category = null,
  notes = null,
  recurrenceId = null
}) {
  const cleanTitle = sanitizeText(title, 300, false);
  if (!cleanTitle) throw new Error("Task title is required.");

  const cleanDuration = validateDurationMinutes(
    durationMinutes,
    DEFAULT_TASK_DURATION_MINUTES
  );
  const cleanCategory = category ? sanitizeText(category, 60, false).toLowerCase() : null;
  const cleanNotes = notes ? sanitizeText(notes, 1000, true) : null;
  const nowIso = new Date().toISOString();

  const res = await runExec(
    db,
    `INSERT INTO tasks (
       chat_id, title, scheduled_at, status, reminder_sent,
       recurrence_id, duration_minutes, category, notes,
       follow_up_status, created_at, updated_at
     )
     VALUES (?, ?, ?, 'pending', 0, ?, ?, ?, ?, 'none', ?, ?)`,
    [
      String(chatId),
      cleanTitle,
      scheduledAt,
      recurrenceId,
      cleanDuration,
      cleanCategory,
      cleanNotes,
      nowIso,
      nowIso
    ]
  );

  const insertedId = res.meta?.last_row_id;
  return await getTaskById(db, chatId, insertedId);
}

export async function getTaskById(db, chatId, taskId) {
  return await runQueryFirst(
    db,
    `SELECT * FROM tasks WHERE id = ? AND chat_id = ?`,
    [taskId, String(chatId)]
  );
}

export async function listTasks(db, chatId, options = {}) {
  const {
    status = "all",
    date = null,
    search = null,
    limit = 50
  } = options;

  const conditions = ["chat_id = ?"];
  const params = [String(chatId)];

  if (status && status !== "all") {
    conditions.push("status = ?");
    params.push(status);
  }

  if (date) {
    const { startUTC, endUTC } = getISTDayRangeUTC(date);
    conditions.push("scheduled_at >= ? AND scheduled_at < ?");
    params.push(startUTC, endUTC);
  }

  if (search) {
    conditions.push("(LOWER(title) LIKE ? OR LOWER(COALESCE(category, '')) LIKE ? OR LOWER(COALESCE(notes, '')) LIKE ?)");
    const pattern = `%${String(search).trim().toLowerCase()}%`;
    params.push(pattern, pattern, pattern);
  }

  params.push(Math.min(Math.max(Number(limit) || 50, 1), 200));

  return await runQueryAll(
    db,
    `SELECT *
     FROM tasks
     WHERE ${conditions.join(" AND ")}
     ORDER BY
       CASE status
         WHEN 'ongoing' THEN 0
         WHEN 'pending' THEN 1
         WHEN 'completed' THEN 2
         WHEN 'rejected' THEN 3
         ELSE 4
       END,
       CASE WHEN scheduled_at IS NULL THEN 1 ELSE 0 END,
       scheduled_at ASC,
       id DESC
     LIMIT ?`,
    params
  );
}

export async function listScheduledTasksInRange(db, chatId, startUTC, endUTC, statuses = ["pending", "completed"]) {
  const placeholders = statuses.map(() => "?").join(", ");
  return await runQueryAll(
    db,
    `SELECT *
     FROM tasks
     WHERE chat_id = ?
       AND status IN (${placeholders})
       AND scheduled_at IS NOT NULL
       AND scheduled_at >= ?
       AND scheduled_at < ?
     ORDER BY scheduled_at ASC, id ASC`,
    [String(chatId), ...statuses, startUTC, endUTC]
  );
}

export async function listPendingScheduledTasksForConflictCheck(db, chatId, windowStartUTC, windowEndUTC, excludeTaskId = null) {
  const params = [String(chatId), windowStartUTC, windowEndUTC];
  let excludeClause = "";
  if (excludeTaskId) {
    excludeClause = "AND id != ?";
    params.push(excludeTaskId);
  }
  return await runQueryAll(
    db,
    `SELECT id, title, scheduled_at, duration_minutes
     FROM tasks
     WHERE chat_id = ?
       AND status = 'pending'
       AND scheduled_at IS NOT NULL
       AND scheduled_at >= ?
       AND scheduled_at <= ?
       ${excludeClause}
     ORDER BY scheduled_at ASC`,
    params
  );
}

export async function updateTask(db, chatId, taskId, updates) {
  const existing = await getTaskById(db, chatId, taskId);
  if (!existing) return null;

  const nextTitle = updates.title !== undefined
    ? sanitizeText(updates.title, 300, false)
    : existing.title;
  if (!nextTitle) throw new Error("Task title cannot be empty.");

  const nextScheduledAt = updates.scheduledAt !== undefined
    ? updates.scheduledAt
    : existing.scheduled_at;
  const nextDuration = updates.durationMinutes !== undefined
    ? validateDurationMinutes(updates.durationMinutes, existing.duration_minutes)
    : existing.duration_minutes;
  const nextCategory = updates.category !== undefined
    ? (updates.category ? sanitizeText(updates.category, 60, false).toLowerCase() : null)
    : existing.category;
  const nextNotes = updates.notes !== undefined
    ? (updates.notes ? sanitizeText(updates.notes, 1000, true) : null)
    : existing.notes;
  const nextStatus = updates.status !== undefined ? updates.status : existing.status;

  // Reset reminder_sent if scheduled_at changed on a pending task
  const scheduleChanged = updates.scheduledAt !== undefined && updates.scheduledAt !== existing.scheduled_at;
  const nextReminderSent = scheduleChanged && nextStatus === "pending"
    ? 0
    : (updates.reminderSent !== undefined ? updates.reminderSent : existing.reminder_sent);
  const nextFollowUpStatus = scheduleChanged && nextStatus === "pending"
    ? "none"
    : (updates.followUpStatus !== undefined ? updates.followUpStatus : existing.follow_up_status);

  const nowIso = new Date().toISOString();
  const nextCompletedAt =
    nextStatus === "completed" && !existing.completed_at
      ? nowIso
      : nextStatus !== "completed"
        ? null
        : existing.completed_at;
  const nextCancelledAt =
    (nextStatus === "cancelled" || nextStatus === "rejected") && !existing.cancelled_at
      ? nowIso
      : nextStatus !== "cancelled" && nextStatus !== "rejected"
        ? null
        : existing.cancelled_at;

  await runExec(
    db,
    `UPDATE tasks
     SET title = ?,
         scheduled_at = ?,
         duration_minutes = ?,
         category = ?,
         notes = ?,
         status = ?,
         reminder_sent = ?,
         follow_up_status = ?,
         completed_at = ?,
         cancelled_at = ?,
         updated_at = ?
     WHERE id = ? AND chat_id = ?`,
    [
      nextTitle,
      nextScheduledAt,
      nextDuration,
      nextCategory,
      nextNotes,
      nextStatus,
      nextReminderSent,
      nextFollowUpStatus,
      nextCompletedAt,
      nextCancelledAt,
      nowIso,
      taskId,
      String(chatId)
    ]
  );

  return await getTaskById(db, chatId, taskId);
}

export async function completeTask(db, chatId, taskId) {
  const nowIso = new Date().toISOString();
  const res = await runExec(
    db,
    `UPDATE tasks
     SET status = 'completed',
         completed_at = ?,
         follow_up_status = 'answered',
         updated_at = ?
     WHERE id = ? AND chat_id = ? AND status IN ('pending', 'ongoing')`,
    [nowIso, nowIso, taskId, String(chatId)]
  );
  if (!(res.meta?.changes > 0)) return null;
  return await getTaskById(db, chatId, taskId);
}

export async function cancelTask(db, chatId, taskId) {
  const nowIso = new Date().toISOString();
  const res = await runExec(
    db,
    `UPDATE tasks
     SET status = 'cancelled',
         cancelled_at = ?,
         follow_up_status = 'answered',
         updated_at = ?
     WHERE id = ? AND chat_id = ? AND status IN ('pending', 'ongoing')`,
    [nowIso, nowIso, taskId, String(chatId)]
  );
  if (!(res.meta?.changes > 0)) return null;
  return await getTaskById(db, chatId, taskId);
}

export async function deleteTask(db, chatId, taskId) {
  const res = await runExec(
    db,
    `DELETE FROM tasks WHERE id = ? AND chat_id = ?`,
    [taskId, String(chatId)]
  );
  return (res.meta?.changes || 0) > 0;
}

export async function findBestMatchingPendingTask(db, chatId, queryText) {
  const term = String(queryText || "").trim().toLowerCase();
  if (!term) return [];

  const pending = await listTasks(db, chatId, { status: "pending", limit: 100 });
  const exact = pending.filter((t) => t.title.toLowerCase() === term);
  if (exact.length) return exact;

  const partial = pending.filter((t) => t.title.toLowerCase().includes(term));
  if (partial.length) return partial;

  const words = term.split(/\s+/).filter((w) => w.length >= 3);
  if (!words.length) return [];

  return pending.filter((t) => {
    const titleLower = t.title.toLowerCase();
    return words.every((w) => titleLower.includes(w));
  });
}

export async function findTasksForAnalytics(db, chatId, startUTC, endUTC) {
  return await runQueryAll(
    db,
    `SELECT *
     FROM tasks
     WHERE chat_id = ?
       AND (
         (scheduled_at IS NOT NULL AND scheduled_at >= ? AND scheduled_at < ?)
         OR
         (scheduled_at IS NULL AND created_at >= ? AND created_at < ?)
       )
     ORDER BY COALESCE(scheduled_at, created_at) ASC`,
    [String(chatId), startUTC, endUTC, startUTC, endUTC]
  );
}
