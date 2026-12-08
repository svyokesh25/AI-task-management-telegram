import { cleanupExpiredDashboardTokens } from "./database/sessions.js";
import { cleanupOldProcessedUpdates } from "./database/state.js";
import { runDailyPlanner } from "./planner/daily-planner.js";
import { runTaskFollowUps } from "./planner/follow-ups.js";
import { runMorningSummaries } from "./planner/morning-summary.js";
import { runWeeklyReports } from "./planner/weekly-report.js";
import { runDueReminders } from "./reminders/reminder-service.js";
import { routeRequest } from "./router.js";
import { runRecurringScheduler } from "./tasks/recurring-service.js";
import { logError, logInfo } from "./utils/logging.js";
import { getISTParts } from "./utils/timezone.js";

export async function runScheduledJobs(env, now = new Date()) {
  const startedAt = Date.now();
  try {
    await runRecurringScheduler(env.DB, now);
    await runDueReminders(env, now);
    await runMorningSummaries(env, now);
    await runTaskFollowUps(env, now);
    await runDailyPlanner(env, now);
    await runWeeklyReports(env, now);

    const p = getISTParts(now);
    if (p.hour === 3 && p.minute === 0) {
      await cleanupOldProcessedUpdates(env.DB, 14);
      await cleanupExpiredDashboardTokens(env.DB);
    }

    logInfo("cron.completed", { durationMs: Date.now() - startedAt });
  } catch (error) {
    logError("cron.failed", error, { durationMs: Date.now() - startedAt });
    throw error;
  }
}

export default {
  async fetch(request, env, ctx) {
    return await routeRequest(request, env, ctx);
  },

  async scheduled(controller, env, ctx) {
    const now = controller?.scheduledTime
      ? new Date(controller.scheduledTime)
      : new Date();
    ctx.waitUntil(runScheduledJobs(env, now));
  }
};
