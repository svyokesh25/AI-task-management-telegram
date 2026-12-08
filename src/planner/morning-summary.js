import { getActiveChatIds, saveConversation } from "../database/conversations.js";
import { runQueryAll } from "../database/db.js";
import { getOrCreateUserSettings, markMorningSummarySent } from "../database/settings.js";
import { listScheduledTasksInRange, listTasks } from "../database/tasks.js";
import { logError, logInfo } from "../utils/logging.js";
import { sendTelegramMessageDetailed } from "../utils/telegram.js";
import {
  addDaysToDateString,
  formatISTDateLabel,
  formatISTTime,
  getISTDateString,
  getISTDayRangeUTC,
  minutesSinceMidnightIST,
  parseHHMMToMinutes
} from "../utils/timezone.js";

export async function buildMorningSummaryText(db, chatId, now = new Date()) {
  const today = getISTDateString(now);
  const { startUTC, endUTC } = getISTDayRangeUTC(today);
  const todayTasks = await listScheduledTasksInRange(
    db,
    chatId,
    startUTC,
    endUTC,
    ["pending", "completed"]
  );

  const yesterday = addDaysToDateString(today, -1);
  const yRange = getISTDayRangeUTC(yesterday);
  const yesterdayUnfinished = await listScheduledTasksInRange(
    db,
    chatId,
    yRange.startUTC,
    yRange.endUTC,
    ["pending"]
  );

  const unscheduledPending = (
    await listTasks(db, chatId, { status: "pending", limit: 15 })
  ).filter((t) => !t.scheduled_at);

  let msg = `☀️ Good morning! Here is your schedule for today (${formatISTDateLabel(today)}):\n\n`;

  if (todayTasks.length) {
    msg += todayTasks
      .map((t) => {
        const icon = t.status === "completed" ? "✅" : "•";
        return `${icon} ${formatISTTime(t.scheduled_at)} — ${t.title} (#${t.id})`;
      })
      .join("\n");
  } else {
    msg += "You have no timed tasks scheduled for today.";
  }

  if (unscheduledPending.length) {
    msg +=
      `\n\n📌 Unscheduled pending tasks (${unscheduledPending.length}):\n` +
      unscheduledPending
        .slice(0, 5)
        .map((t) => `• #${t.id} ${t.title}`)
        .join("\n");
  }

  if (yesterdayUnfinished.length) {
    msg +=
      `\n\n⏳ Yesterday's unfinished tasks (${yesterdayUnfinished.length}):\n` +
      yesterdayUnfinished
        .slice(0, 5)
        .map((t) => `• #${t.id} ${t.title}`)
        .join("\n") +
      `\n\nReply with any updates (e.g. "I finished #..." or "Move #... to 6 PM").`;
  }

  return msg;
}

export async function runMorningSummaries(env, now = new Date()) {
  const today = getISTDateString(now);
  const currentMins = minutesSinceMidnightIST(now);
  const chatIds = await getActiveChatIds(env.DB);
  let sentCount = 0;

  for (const chatId of chatIds) {
    try {
      const settings = await getOrCreateUserSettings(env.DB, chatId);
      if (!settings.morning_summary_enabled) continue;
      if (settings.morning_summary_last_sent_date === today) continue;

      const targetMins = parseHHMMToMinutes(settings.morning_summary_time) ?? 7 * 60;
      if (currentMins < targetMins) continue;

      // Atomic claim on user_settings
      const claimed = await runQueryAll(
        env.DB,
        `UPDATE user_settings
         SET morning_summary_last_sent_date = ?, updated_at = ?
         WHERE chat_id = ?
           AND (morning_summary_last_sent_date IS NULL OR morning_summary_last_sent_date != ?)
         RETURNING chat_id`,
        [today, now.toISOString(), chatId, today]
      );
      if (!claimed.length) continue;

      const message = await buildMorningSummaryText(env.DB, chatId, now);
      const delivery = await sendTelegramMessageDetailed(env, chatId, message);

      if (delivery.ok) {
        await saveConversation(env.DB, chatId, "assistant", message);
        sentCount += 1;
        logInfo("planner.morning_summary_sent", { chatId, date: today });
      } else {
        // Revert so it can retry next cron tick
        await markMorningSummarySent(env.DB, chatId, settings.morning_summary_last_sent_date);
      }
    } catch (error) {
      logError("planner.morning_summary_error", error, { chatId });
    }
  }

  return sentCount;
}
