import { getActiveChatIds, saveConversation } from "../database/conversations.js";
import { runExec, runQueryAll } from "../database/db.js";
import { getOrCreateUserSettings } from "../database/settings.js";
import { setConversationState } from "../database/state.js";
import { listTasks } from "../database/tasks.js";
import { logError, logInfo } from "../utils/logging.js";
import { sendTelegramMessageDetailed } from "../utils/telegram.js";
import {
  formatIST,
  getISTDateString,
  getTomorrowDateLabel,
  minutesSinceMidnightIST,
  parseHHMMToMinutes
} from "../utils/timezone.js";

export async function runDailyPlanner(env, now = new Date()) {
  const today = getISTDateString(now);
  const currentMins = minutesSinceMidnightIST(now);
  const chatIds = await getActiveChatIds(env.DB);
  let sentCount = 0;

  // Recover stale 'sending' rows older than 5 minutes
  const staleCutoff = new Date(now.getTime() - 5 * 60 * 1000).toISOString();
  await runExec(
    env.DB,
    `UPDATE daily_planner_log
     SET status = 'pending', claimed_at = NULL
     WHERE status = 'sending' AND claimed_at IS NOT NULL AND claimed_at <= ?`,
    [staleCutoff]
  );

  for (const chatId of chatIds) {
    try {
      const settings = await getOrCreateUserSettings(env.DB, chatId);
      if (!settings.daily_planner_enabled) continue;

      const targetMins = parseHHMMToMinutes(settings.daily_planner_time) ?? 23 * 60;
      if (currentMins < targetMins) continue;

      await runExec(
        env.DB,
        `INSERT OR IGNORE INTO daily_planner_log (chat_id, prompt_date, status)
         VALUES (?, ?, 'pending')`,
        [chatId, today]
      );

      const claimed = await runQueryAll(
        env.DB,
        `UPDATE daily_planner_log
         SET status = 'sending', claimed_at = ?
         WHERE chat_id = ?
           AND prompt_date = ?
           AND status IN ('pending', 'failed')
         RETURNING id`,
        [now.toISOString(), chatId, today]
      );

      if (!claimed.length) continue;

      const tomorrowLabel = getTomorrowDateLabel(now);
      const pendingTasks = await listTasks(env.DB, chatId, {
        status: "pending",
        limit: 10
      });

      const unfinishedText = pendingTasks.length
        ? "\n\nPending tasks:\n" +
          pendingTasks
            .map((t) => {
              const time = t.scheduled_at ? ` (${formatIST(t.scheduled_at)})` : "";
              return `• #${t.id} ${t.title}${time}`;
            })
            .join("\n")
        : "\n\nYou currently have no pending tasks.";

      const message =
        `🌙 Good evening! What is your plan for tomorrow (${tomorrowLabel})?\n\n` +
        `Reply naturally with your schedule and I'll create all tasks and reminders without duplicates.\n` +
        `Example: "Tomorrow gym at 7 AM, office at 9:30 AM and Python study at 9 PM."` +
        unfinishedText;

      const delivery = await sendTelegramMessageDetailed(env, chatId, message);
      if (delivery.ok) {
        await runExec(
          env.DB,
          `UPDATE daily_planner_log
           SET status = 'sent', sent_at = ?, claimed_at = NULL
           WHERE id = ?`,
          [now.toISOString(), claimed[0].id]
        );
        await saveConversation(env.DB, chatId, "assistant", message);
        await setConversationState(
          env.DB,
          chatId,
          "daily_planner_reply",
          { promptDate: today },
          480
        );
        sentCount += 1;
        logInfo("planner.daily_prompt_sent", { chatId, date: today });
      } else {
        await runExec(
          env.DB,
          `UPDATE daily_planner_log
           SET status = 'failed', claimed_at = NULL
           WHERE id = ?`,
          [claimed[0].id]
        );
      }
    } catch (error) {
      logError("planner.daily_prompt_error", error, { chatId });
    }
  }

  return sentCount;
}
