import {
  claimNotification,
  findDueNotifications,
  markNotificationFailed,
  markNotificationSent,
  recoverStuckProcessingNotifications
} from "../database/notifications.js";
import { getTaskById } from "../database/tasks.js";
import { runExec } from "../database/db.js";
import { logError, logInfo, logWarn } from "../utils/logging.js";
import { sendTelegramMessageDetailed } from "../utils/telegram.js";
import { formatIST } from "../utils/timezone.js";

function buildNotificationText(notif, task) {
  let payload = null;
  if (notif.payload) {
    try {
      payload = JSON.parse(notif.payload);
    } catch {
      payload = null;
    }
  }

  if (payload?.text) {
    return { text: payload.text, replyMarkup: payload.reply_markup };
  }

  const title = task?.title || payload?.title || "Scheduled task";
  const scheduledFor = task?.scheduled_at || payload?.scheduledAt || notif.scheduled_at;
  const leadMinutes = Number(payload?.leadMinutes || 0);

  const header =
    leadMinutes > 0
      ? `⏰ Your "${title}" starts in ${leadMinutes} minutes.`
      : `⏰ Task reminder: ${title}`;

  const text = `${header}\n\nScheduled for: ${formatIST(scheduledFor)}\n\nReply "done" or use /done ${notif.task_id || ""} when completed.`;

  const replyMarkup = notif.task_id
    ? {
        inline_keyboard: [
          [
            { text: "✅ Done", callback_data: `task:done:${notif.task_id}` },
            { text: "⏰ +30m", callback_data: `task:snooze30:${notif.task_id}` }
          ]
        ]
      }
    : undefined;

  return { text, replyMarkup };
}

export async function processDueNotifications(env, now = new Date()) {
  const nowIso = now.toISOString();

  await recoverStuckProcessingNotifications(env.DB, 5);
  const due = await findDueNotifications(env.DB, nowIso, 50);

  let sentCount = 0;
  let failedCount = 0;

  for (const item of due) {
    const claimed = await claimNotification(env.DB, item.id);
    if (!claimed) continue;

    try {
      let task = null;
      if (claimed.task_id) {
        task = await getTaskById(env.DB, claimed.chat_id, claimed.task_id);
        if (!task || task.status !== "pending") {
          await runExec(
            env.DB,
            `UPDATE notification_log SET status = 'cancelled', claimed_at = NULL, updated_at = ? WHERE id = ?`,
            [new Date().toISOString(), claimed.id]
          );
          continue;
        }
      }

      const { text, replyMarkup } = buildNotificationText(claimed, task);
      const delivery = await sendTelegramMessageDetailed(
        env,
        claimed.chat_id,
        text,
        replyMarkup ? { reply_markup: replyMarkup } : {}
      );

      if (delivery.ok) {
        // Only mark sent AFTER Telegram confirms success
        await markNotificationSent(env.DB, claimed.id);
        if (task) {
          await runExec(
            env.DB,
            `UPDATE tasks SET reminder_sent = 1, updated_at = ? WHERE id = ?`,
            [new Date().toISOString(), task.id]
          );
        }
        sentCount += 1;
        logInfo("notification.sent", {
          notificationId: claimed.id,
          chatId: claimed.chat_id,
          taskId: claimed.task_id,
          type: claimed.notification_type
        });
      } else {
        const res = await markNotificationFailed(
          env.DB,
          claimed.id,
          claimed.attempts,
          delivery.error,
          delivery.permanent,
          now
        );
        failedCount += 1;
        logWarn("notification.delivery_failed", {
          notificationId: claimed.id,
          attempts: claimed.attempts,
          deadLetter: res.deadLetter,
          error: delivery.error
        });
      }
    } catch (error) {
      const res = await markNotificationFailed(
        env.DB,
        claimed.id,
        claimed.attempts,
        error?.message || "Unexpected notification error",
        false,
        now
      );
      failedCount += 1;
      logError("notification.processing_error", error, {
        notificationId: claimed.id,
        deadLetter: res.deadLetter
      });
    }
  }

  return { checked: due.length, sentCount, failedCount };
}
