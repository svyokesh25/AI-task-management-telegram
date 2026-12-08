import { enqueueNotification } from "../database/notifications.js";
import { getOrCreateUserSettings } from "../database/settings.js";
import { runQueryAll } from "../database/db.js";
import { logInfo } from "../utils/logging.js";
import { processDueNotifications } from "./notification-service.js";

export async function enqueueTaskReminder(db, task, settings = null, now = new Date()) {
  if (!task || task.status !== "pending" || !task.scheduled_at || task.reminder_sent) {
    return false;
  }

  const userSettings = settings || (await getOrCreateUserSettings(db, task.chat_id));
  const leadMinutes = Number(userSettings.reminder_lead_minutes ?? 10);

  const scheduledMs = new Date(task.scheduled_at).getTime();
  if (Number.isNaN(scheduledMs)) return false;

  const targetNotifyMs = scheduledMs - leadMinutes * 60 * 1000;
  const effectiveLead =
    targetNotifyMs < now.getTime()
      ? Math.max(0, Math.round((scheduledMs - now.getTime()) / 60000))
      : leadMinutes;

  // Fire immediately if we are already inside the lead window
  const notifyAtIso = new Date(
    Math.max(targetNotifyMs, now.getTime())
  ).toISOString();

  const dedupeKey = `task_reminder:${task.id}:${task.scheduled_at}`;
  await enqueueNotification(db, {
    chatId: task.chat_id,
    taskId: task.id,
    notificationType: "task_reminder",
    dedupeKey,
    scheduledAt: notifyAtIso,
    payload: {
      title: task.title,
      scheduledAt: task.scheduled_at,
      leadMinutes: effectiveLead
    }
  });

  return true;
}

/**
 * Finds any pending scheduled tasks (e.g. legacy tasks from before 0003 or missed reminders)
 * that do not yet have an active notification_log entry and queues them safely.
 */
export async function syncMissingTaskReminders(db, now = new Date()) {
  // Look ahead 24h and recover missed reminders from the last 24h
  const windowEnd = new Date(now.getTime() + 24 * 3600 * 1000).toISOString();
  const staleCutoff = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();

  const tasks = await runQueryAll(
    db,
    `SELECT t.*
     FROM tasks t
     WHERE t.status = 'pending'
       AND t.reminder_sent = 0
       AND t.scheduled_at IS NOT NULL
       AND t.scheduled_at <= ?
       AND t.scheduled_at >= ?
       AND NOT EXISTS (
         SELECT 1 FROM notification_log n
         WHERE n.dedupe_key = 'task_reminder:' || t.id || ':' || t.scheduled_at
       )
     ORDER BY t.scheduled_at ASC
     LIMIT 50`,
    [windowEnd, staleCutoff]
  );

  let queued = 0;
  for (const task of tasks) {
    const ok = await enqueueTaskReminder(db, task, null, now);
    if (ok) queued += 1;
  }

  if (queued > 0) {
    logInfo("reminders.synced_missing", { count: queued });
  }
  return queued;
}

export async function runDueReminders(env, now = new Date()) {
  await syncMissingTaskReminders(env.DB, now);
  return await processDueNotifications(env, now);
}
