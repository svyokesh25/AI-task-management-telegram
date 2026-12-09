import { MAX_NOTIFICATION_ATTEMPTS } from "../config.js";
import { runExec, runQueryAll } from "./db.js";

export async function enqueueNotification(db, {
  chatId,
  taskId = null,
  notificationType,
  dedupeKey,
  scheduledAt,
  payload = null
}) {
  const nowIso = new Date().toISOString();
  const payloadStr = payload ? JSON.stringify(payload) : null;

  await runExec(
    db,
    `INSERT OR IGNORE INTO notification_log (
       chat_id, task_id, notification_type, dedupe_key,
       status, attempts, scheduled_at, payload, next_retry_at,
       created_at, updated_at
     )
     VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, ?)`,
    [
      String(chatId),
      taskId,
      notificationType,
      dedupeKey,
      scheduledAt,
      payloadStr,
      scheduledAt,
      nowIso,
      nowIso
    ]
  );
}

export async function recoverStuckProcessingNotifications(db, staleMinutes = 5) {
  const staleCutoff = new Date(Date.now() - staleMinutes * 60 * 1000).toISOString();
  const nowIso = new Date().toISOString();

  await runExec(
    db,
    `UPDATE notification_log
     SET status = 'retry',
         claimed_at = NULL,
         next_retry_at = ?,
         last_error = COALESCE(last_error, 'Recovered from interrupted worker execution'),
         updated_at = ?
     WHERE status = 'processing'
       AND claimed_at IS NOT NULL
       AND claimed_at <= ?`,
    [nowIso, nowIso, staleCutoff]
  );
}

export async function findDueNotifications(db, nowIso, limit = 50) {
  return await runQueryAll(
    db,
    `SELECT *
     FROM notification_log
     WHERE status IN ('pending', 'retry')
       AND attempts < ?
       AND COALESCE(next_retry_at, scheduled_at) <= ?
     ORDER BY COALESCE(next_retry_at, scheduled_at) ASC, id ASC
     LIMIT ?`,
    [MAX_NOTIFICATION_ATTEMPTS, nowIso, limit]
  );
}

export async function claimNotification(db, id) {
  const nowIso = new Date().toISOString();
  const rows = await runQueryAll(
    db,
    `UPDATE notification_log
     SET status = 'processing',
         claimed_at = ?,
         attempts = attempts + 1,
         updated_at = ?
     WHERE id = ?
       AND status IN ('pending', 'retry')
     RETURNING *`,
    [nowIso, nowIso, id]
  );
  return rows[0] || null;
}

export async function markNotificationSent(db, id) {
  const nowIso = new Date().toISOString();
  await runExec(
    db,
    `UPDATE notification_log
     SET status = 'sent',
         sent_at = ?,
         claimed_at = NULL,
         last_error = NULL,
         updated_at = ?
     WHERE id = ?`,
    [nowIso, nowIso, id]
  );
}

export async function markNotificationFailed(db, id, attempts, errorMessage, permanent = false, now = new Date()) {
  const nowMs = now.getTime();
  const nowIso = new Date(nowMs).toISOString();
  const deadLetter = permanent || attempts >= MAX_NOTIFICATION_ATTEMPTS;

  // Exponential backoff: 1m, 2m, 5m, 15m
  const backoffMinutes = [1, 2, 5, 15][Math.min(Math.max(attempts - 1, 0), 3)];
  const nextRetryIso = deadLetter
    ? null
    : new Date(nowMs + backoffMinutes * 60 * 1000).toISOString();

  await runExec(
    db,
    `UPDATE notification_log
     SET status = ?,
         last_error = ?,
         next_retry_at = ?,
         claimed_at = NULL,
         updated_at = ?
     WHERE id = ?`,
    [
      deadLetter ? "dead_letter" : "retry",
      String(errorMessage || "Delivery failed").slice(0, 500),
      nextRetryIso,
      nowIso,
      id
    ]
  );

  return { deadLetter, nextRetryIso };
}

export async function cancelPendingTaskNotifications(db, taskId) {
  const nowIso = new Date().toISOString();
  await runExec(
    db,
    `UPDATE notification_log
     SET status = 'cancelled', updated_at = ?
     WHERE task_id = ? AND status IN ('pending', 'retry')`,
    [nowIso, taskId]
  );
}
