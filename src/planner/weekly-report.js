import { getActiveChatIds, saveConversation } from "../database/conversations.js";
import { runQueryAll } from "../database/db.js";
import { getOrCreateUserSettings, markWeeklyReportSent } from "../database/settings.js";
import { findTasksForAnalytics } from "../database/tasks.js";
import { logError, logInfo } from "../utils/logging.js";
import { sendTelegramMessageDetailed } from "../utils/telegram.js";
import {
  formatISTDateLabel,
  getISTDateString,
  getISTDayRangeUTC,
  getISTMonthRangeUTC,
  getISTParts,
  getISTWeekRangeUTC,
  minutesSinceMidnightIST,
  parseHHMMToMinutes
} from "../utils/timezone.js";

export async function computeAnalytics(db, chatId, { startUTC, endUTC, startDate, endDate }, now = new Date()) {
  const tasks = await findTasksForAnalytics(db, chatId, startUTC, endUTC);
  const nowMs = now.getTime();

  let completed = 0;
  let pending = 0;
  let cancelled = 0;
  let missed = 0;
  let recurringTotal = 0;
  let recurringCompleted = 0;

  const byCategory = {};
  const completedByDay = {};

  for (const t of tasks) {
    const cat = t.category || "uncategorized";
    if (!byCategory[cat]) {
      byCategory[cat] = { total: 0, completed: 0, pending: 0 };
    }
    byCategory[cat].total += 1;

    if (t.recurrence_id) {
      recurringTotal += 1;
    }

    if (t.status === "completed") {
      completed += 1;
      byCategory[cat].completed += 1;
      if (t.recurrence_id) recurringCompleted += 1;

      const dayRef = t.completed_at || t.scheduled_at || t.updated_at;
      if (dayRef) {
        const istDay = getISTDateString(new Date(dayRef));
        completedByDay[istDay] = (completedByDay[istDay] || 0) + 1;
      }
    } else if (t.status === "cancelled") {
      cancelled += 1;
    } else {
      pending += 1;
      byCategory[cat].pending += 1;
      if (t.scheduled_at) {
        const schedMs = new Date(t.scheduled_at).getTime();
        if (!Number.isNaN(schedMs) && schedMs < nowMs) {
          missed += 1;
        }
      }
    }
  }

  const total = tasks.length;
  const activeTotal = total - cancelled;
  const completionRate =
    activeTotal > 0 ? Math.round((completed / activeTotal) * 100) : 0;
  const recurringRate =
    recurringTotal > 0 ? Math.round((recurringCompleted / recurringTotal) * 100) : 0;

  let maxCompleted = 0;
  let mostProductiveDays = [];
  for (const [day, cnt] of Object.entries(completedByDay)) {
    if (cnt > maxCompleted) {
      maxCompleted = cnt;
      mostProductiveDays = [day];
    } else if (cnt === maxCompleted && cnt > 0) {
      mostProductiveDays.push(day);
    }
  }

  return {
    startDate,
    endDate,
    total,
    completed,
    pending,
    cancelled,
    missed,
    completionRate,
    recurringTotal,
    recurringCompleted,
    recurringRate,
    mostProductiveDays,
    mostProductiveDayCount: maxCompleted,
    byCategory,
    completedByDay
  };
}

export function formatAnalyticsReport(title, stats) {
  const dayNames = stats.mostProductiveDays.length
    ? stats.mostProductiveDays
        .map((d) => `${formatISTDateLabel(d)} (${stats.mostProductiveDayCount} done)`)
        .join(", ")
    : "No completed tasks yet";

  const catLines = Object.entries(stats.byCategory)
    .sort((a, b) => b[1].total - a[1].total)
    .slice(0, 6)
    .map(([cat, info]) => `• ${cat}: ${info.completed}/${info.total} completed`);

  return (
    `📊 ${title} (${formatISTDateLabel(stats.startDate)} – ${formatISTDateLabel(stats.endDate)})\n\n` +
    `• Total tasks: ${stats.total}\n` +
    `• Completed: ${stats.completed}\n` +
    `• Pending: ${stats.pending}\n` +
    `• Missed / Overdue: ${stats.missed}\n` +
    `• Cancelled: ${stats.cancelled}\n` +
    `• Completion rate: ${stats.completionRate}%\n` +
    `• Recurring consistency: ${stats.recurringCompleted}/${stats.recurringTotal} (${stats.recurringRate}%)\n` +
    `• Most productive day: ${dayNames}` +
    (catLines.length ? `\n\nBy category:\n${catLines.join("\n")}` : "")
  );
}

export async function getProductivitySummaryText(db, chatId, period = "weekly", now = new Date()) {
  if (period === "daily") {
    const today = getISTDateString(now);
    const { startUTC, endUTC } = getISTDayRangeUTC(today);
    const stats = await computeAnalytics(
      db,
      chatId,
      { startUTC, endUTC, startDate: today, endDate: today },
      now
    );
    return formatAnalyticsReport("Daily Productivity Report", stats);
  }

  if (period === "monthly") {
    const range = getISTMonthRangeUTC(now);
    const stats = await computeAnalytics(db, chatId, range, now);
    return formatAnalyticsReport("Monthly Productivity Report", stats);
  }

  const range = getISTWeekRangeUTC(now, 0);
  const stats = await computeAnalytics(db, chatId, range, now);
  return formatAnalyticsReport("Weekly Productivity Report", stats);
}

export async function runWeeklyReports(env, now = new Date()) {
  const parts = getISTParts(now);
  const currentMins = minutesSinceMidnightIST(now);
  const weekRange = getISTWeekRangeUTC(now, 0);
  const weekKey = weekRange.startDate;

  const chatIds = await getActiveChatIds(env.DB);
  let sentCount = 0;

  for (const chatId of chatIds) {
    try {
      const settings = await getOrCreateUserSettings(env.DB, chatId);
      if (!settings.weekly_report_enabled) continue;
      if (settings.weekly_report_last_sent_week === weekKey) continue;
      if (parts.weekday !== Number(settings.weekly_report_day ?? 0)) continue;

      const targetMins = parseHHMMToMinutes(settings.weekly_report_time) ?? 20 * 60;
      if (currentMins < targetMins) continue;

      const claimed = await runQueryAll(
        env.DB,
        `UPDATE user_settings
         SET weekly_report_last_sent_week = ?, updated_at = ?
         WHERE chat_id = ?
           AND (weekly_report_last_sent_week IS NULL OR weekly_report_last_sent_week != ?)
         RETURNING chat_id`,
        [weekKey, now.toISOString(), chatId, weekKey]
      );
      if (!claimed.length) continue;

      const stats = await computeAnalytics(env.DB, chatId, weekRange, now);
      const message = formatAnalyticsReport("Weekly Productivity Report", stats);
      const delivery = await sendTelegramMessageDetailed(env, chatId, message);

      if (delivery.ok) {
        await saveConversation(env.DB, chatId, "assistant", message);
        sentCount += 1;
        logInfo("planner.weekly_report_sent", { chatId, weekKey });
      } else {
        await markWeeklyReportSent(env.DB, chatId, settings.weekly_report_last_sent_week);
      }
    } catch (error) {
      logError("planner.weekly_report_error", error, { chatId });
    }
  }

  return sentCount;
}
