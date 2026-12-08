import { DEFAULT_TASK_DURATION_MINUTES } from "../config.js";
import { saveConversation } from "../database/conversations.js";
import { runExec, runQueryAll } from "../database/db.js";
import { getOrCreateUserSettings } from "../database/settings.js";
import { setConversationState } from "../database/state.js";
import { logError, logInfo } from "../utils/logging.js";
import { sendTelegramMessageDetailed } from "../utils/telegram.js";
import { formatIST } from "../utils/timezone.js";

/**
 * Checks for pending tasks whose scheduled end time passed >= 15 minutes ago
 * (within the last 36 hours) and sends a completion follow-up once per task.
 */
export async function runTaskFollowUps(env, now = new Date()) {
  const nowMs = now.getTime();
  const minWindowIso = new Date(nowMs - 36 * 3600 * 1000).toISOString();
  const maxStartIso = new Date(nowMs - 15 * 60 * 1000).toISOString();

  const candidates = await runQueryAll(
    env.DB,
    `SELECT *
     FROM tasks
     WHERE status = 'pending'
       AND follow_up_status = 'none'
       AND scheduled_at IS NOT NULL
       AND scheduled_at >= ?
       AND scheduled_at <= ?
     ORDER BY scheduled_at ASC
     LIMIT 30`,
    [minWindowIso, maxStartIso]
  );

  let sentCount = 0;

  for (const task of candidates) {
    try {
      const settings = await getOrCreateUserSettings(env.DB, task.chat_id);
      if (!settings.follow_up_enabled) continue;

      const durationMs =
        (Number(task.duration_minutes) || DEFAULT_TASK_DURATION_MINUTES) * 60 * 1000;
      const startMs = new Date(task.scheduled_at).getTime();
      if (Number.isNaN(startMs)) continue;

      // Wait until task end + 15 minutes
      if (nowMs < startMs + durationMs + 15 * 60 * 1000) continue;

      const claimed = await runQueryAll(
        env.DB,
        `UPDATE tasks
         SET follow_up_status = 'asking', updated_at = ?
         WHERE id = ? AND status = 'pending' AND follow_up_status = 'none'
         RETURNING id`,
        [now.toISOString(), task.id]
      );
      if (!claimed.length) continue;

      const message =
        `📝 Follow-up: Did you complete "${task.title}" (scheduled for ${formatIST(task.scheduled_at)})?\n\n` +
        `Reply "yes" to mark it done, or tell me a new time if you'd like to reschedule it.`;

      const replyMarkup = {
        inline_keyboard: [
          [
            { text: "✅ Completed", callback_data: `task:done:${task.id}` },
            { text: "📅 Reschedule +1d", callback_data: `task:reschedule1d:${task.id}` },
            { text: "🚫 Cancel", callback_data: `task:cancel:${task.id}` }
          ]
        ]
      };

      const delivery = await sendTelegramMessageDetailed(
        env,
        task.chat_id,
        message,
        { reply_markup: replyMarkup }
      );

      if (delivery.ok) {
        await runExec(
          env.DB,
          `UPDATE tasks
           SET follow_up_status = 'asked', follow_up_sent_at = ?, updated_at = ?
           WHERE id = ?`,
          [now.toISOString(), now.toISOString(), task.id]
        );
        await saveConversation(env.DB, task.chat_id, "assistant", message);
        await setConversationState(
          env.DB,
          task.chat_id,
          "task_follow_up",
          { taskId: task.id, title: task.title },
          240
        );
        sentCount += 1;
        logInfo("planner.follow_up_sent", {
          chatId: task.chat_id,
          taskId: task.id
        });
      } else {
        await runExec(
          env.DB,
          `UPDATE tasks SET follow_up_status = 'none', updated_at = ? WHERE id = ?`,
          [now.toISOString(), task.id]
        );
      }
    } catch (error) {
      logError("planner.follow_up_error", error, { taskId: task.id });
    }
  }

  return sentCount;
}
