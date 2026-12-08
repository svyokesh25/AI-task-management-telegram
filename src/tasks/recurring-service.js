import {
  createRecurringTask,
  deactivateRecurringTask,
  getRecurringTaskById,
  listRecurringTasks,
  updateRecurringTaskSchedule
} from "../database/recurring.js";
import { getOrCreateUserSettings } from "../database/settings.js";
import { createTask } from "../database/tasks.js";
import { runQueryAll, runQueryFirst } from "../database/db.js";
import { enqueueTaskReminder } from "../reminders/reminder-service.js";
import { logError, logInfo } from "../utils/logging.js";
import {
  addDaysToDateString,
  daysInMonth,
  getISTDateString,
  getWeekdayForISTDate,
  isValidDateString,
  istDateTimeToUTCISO
} from "../utils/timezone.js";

const WEEKDAY_INDEX = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6
};

function parseRecurrenceDaysSet(recurrenceDaysJson) {
  if (!recurrenceDaysJson) return new Set();
  try {
    const parsed = JSON.parse(recurrenceDaysJson);
    if (Array.isArray(parsed)) {
      return new Set(
        parsed
          .map((d) => WEEKDAY_INDEX[String(d).toLowerCase().slice(0, 3)])
          .filter((n) => n !== undefined)
      );
    }
  } catch {
    // fallback comma-separated
  }
  return new Set(
    String(recurrenceDaysJson)
      .split(",")
      .map((d) => WEEKDAY_INDEX[d.trim().toLowerCase().slice(0, 3)])
      .filter((n) => n !== undefined)
  );
}

/**
 * Computes the next IST date string >= fromDateStr matching the recurrence rule,
 * preserving the original monthly target day (e.g. 31st -> Feb 28/29 -> Mar 31).
 */
export function computeNextOccurrenceDate(rule, fromDateStr) {
  const start = rule.start_date && fromDateStr < rule.start_date
    ? rule.start_date
    : fromDateStr;

  const end = rule.end_date && isValidDateString(rule.end_date)
    ? rule.end_date
    : null;

  if (end && start > end) return null;

  if (rule.recurrence_type === "daily") {
    return !end || start <= end ? start : null;
  }

  if (rule.recurrence_type === "weekly" || rule.recurrence_type === "weekdays") {
    const allowedDays = parseRecurrenceDaysSet(rule.recurrence_days);
    if (!allowedDays.size) return null;

    for (let offset = 0; offset <= 7; offset += 1) {
      const candidate = addDaysToDateString(start, offset);
      if (end && candidate > end) return null;
      if (allowedDays.has(getWeekdayForISTDate(candidate))) {
        return candidate;
      }
    }
    return null;
  }

  if (rule.recurrence_type === "monthly") {
    const targetDay = Math.min(Math.max(Number(rule.recurrence_days) || Number(rule.start_date.slice(8, 10)), 1), 31);
    let year = Number(start.slice(0, 4));
    let month = Number(start.slice(5, 7));

    for (let i = 0; i < 24; i += 1) {
      const maxDay = daysInMonth(year, month);
      const clampedDay = Math.min(targetDay, maxDay);
      const candidate = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(clampedDay).padStart(2, "0")}`;

      if (candidate >= start) {
        if (end && candidate > end) return null;
        return candidate;
      }

      month += 1;
      if (month > 12) {
        month = 1;
        year += 1;
      }
    }
    return null;
  }

  return null;
}

export function computeNextRunUTC(rule, minUTC = new Date(), minDateStr = null) {
  const todayIST = minDateStr || getISTDateString(minUTC);
  let cursorDate = rule.start_date > todayIST ? rule.start_date : todayIST;

  for (let guard = 0; guard < 400; guard += 1) {
    const occDate = computeNextOccurrenceDate(rule, cursorDate);
    if (!occDate) return null;
    const utcIso = istDateTimeToUTCISO(occDate, rule.scheduled_time);
    if (!utcIso) return null;

    if (new Date(utcIso).getTime() >= minUTC.getTime()) {
      return { dateStr: occDate, utcIso };
    }

    cursorDate = addDaysToDateString(occDate, 1);
  }
  return null;
}

export async function createRecurringSchedule(db, {
  chatId,
  title,
  recurrenceType,
  recurrenceDays = null,
  scheduledTime,
  startDate = null,
  endDate = null,
  durationMinutes,
  category = null
}, now = new Date()) {
  const settings = await getOrCreateUserSettings(db, chatId);
  const effStartDate = startDate && isValidDateString(startDate)
    ? startDate
    : getISTDateString(now);

  const draftRule = {
    recurrence_type: recurrenceType,
    recurrence_days: recurrenceDays,
    scheduled_time: scheduledTime,
    start_date: effStartDate,
    end_date: endDate
  };

  const firstRun = computeNextRunUTC(draftRule, now, effStartDate);
  const created = await createRecurringTask(db, {
    chatId,
    title,
    recurrenceType,
    recurrenceDays,
    scheduledTime,
    startDate: effStartDate,
    endDate,
    nextRunAt: firstRun ? firstRun.utcIso : null,
    durationMinutes: durationMinutes ?? settings.default_task_duration_minutes,
    category
  });

  if (created && firstRun) {
    await materializeOccurrencesForRule(db, created, now, 48);
  }

  return await getRecurringTaskById(db, chatId, created.id);
}

/**
 * Materializes upcoming occurrences within `lookaheadHours` into `tasks` so
 * /today, /tomorrow, morning summary, conflict checks, and reminders work uniformly.
 */
export async function materializeOccurrencesForRule(
  db,
  rule,
  now = new Date(),
  lookaheadHours = 48
) {
  if (!rule.active || !rule.next_run_at) return 0;

  const horizonMs = now.getTime() + lookaheadHours * 3600 * 1000;
  const settings = await getOrCreateUserSettings(db, rule.chat_id);

  let createdCount = 0;
  let currentNextRunAt = rule.next_run_at;
  let lastGeneratedDate = rule.last_generated_date || null;

  for (let safety = 0; safety < 14; safety += 1) {
    if (!currentNextRunAt) break;
    const runMs = new Date(currentNextRunAt).getTime();
    if (Number.isNaN(runMs) || runMs > horizonMs) break;

    const runDateIST = getISTDateString(new Date(runMs));

    // Check if task already exists for this recurrence + scheduled_at (duplicate prevention)
    const existing = await runQueryFirst(
      db,
      `SELECT id FROM tasks WHERE recurrence_id = ? AND scheduled_at = ?`,
      [rule.id, currentNextRunAt]
    );

    if (!existing) {
      // Only materialize if it's not stale (> 12h old missed occurrence during downtime: skip old ones)
      const isTooOld = runMs < now.getTime() - 12 * 3600 * 1000;
      if (!isTooOld) {
        try {
          const task = await createTask(db, {
            chatId: rule.chat_id,
            title: rule.title,
            scheduledAt: currentNextRunAt,
            durationMinutes: rule.duration_minutes,
            category: rule.category,
            recurrenceId: rule.id
          });
          if (task) {
            await enqueueTaskReminder(db, task, settings, now);
            createdCount += 1;
          }
        } catch (err) {
          // Unique index prevents duplicate insertion on concurrent runs
          if (!/UNIQUE/i.test(String(err?.message || ""))) {
            throw err;
          }
        }
      }
      lastGeneratedDate = runDateIST;
    }

    const nextAfterDate = addDaysToDateString(runDateIST, 1);
    const next = computeNextRunUTC(
      rule,
      new Date(runMs + 60 * 1000),
      nextAfterDate
    );

    if (!next) {
      await updateRecurringTaskSchedule(db, rule.id, {
        nextRunAt: null,
        lastGeneratedDate,
        active: 0
      });
      currentNextRunAt = null;
      break;
    }

    currentNextRunAt = next.utcIso;
    await updateRecurringTaskSchedule(db, rule.id, {
      nextRunAt: currentNextRunAt,
      lastGeneratedDate,
      active: 1
    });
  }

  return createdCount;
}

export async function runRecurringScheduler(db, now = new Date()) {
  const horizonIso = new Date(now.getTime() + 48 * 3600 * 1000).toISOString();
  const rules = await runQueryAll(
    db,
    `SELECT * FROM recurring_tasks
     WHERE active = 1
       AND next_run_at IS NOT NULL
       AND next_run_at <= ?
     ORDER BY next_run_at ASC
     LIMIT 100`,
    [horizonIso]
  );

  let totalCreated = 0;
  for (const rule of rules) {
    try {
      totalCreated += await materializeOccurrencesForRule(db, rule, now, 48);
    } catch (error) {
      logError("recurring.materialize_failed", error, { recurringId: rule.id });
    }
  }

  if (totalCreated > 0) {
    logInfo("recurring.materialized", { count: totalCreated });
  }
  return totalCreated;
}

export async function stopRecurringByIdOrQuery(db, chatId, { recurringId, taskQuery }) {
  if (recurringId) {
    const rec = await getRecurringTaskById(db, chatId, recurringId);
    if (!rec || !rec.active) return { found: false };
    await deactivateRecurringTask(db, chatId, recurringId);
    return { found: true, recurring: rec };
  }

  const activeList = await listRecurringTasks(db, chatId, true);
  const q = String(taskQuery || "").trim().toLowerCase();
  const matches = q
    ? activeList.filter((r) => r.title.toLowerCase().includes(q))
    : [];

  if (!matches.length) return { found: false };
  if (matches.length > 1) return { found: false, ambiguous: matches };

  await deactivateRecurringTask(db, chatId, matches[0].id);
  return { found: true, recurring: matches[0] };
}

export function formatRecurringDescription(rec) {
  let freq = rec.recurrence_type;
  if (rec.recurrence_type === "weekly" && rec.recurrence_days) {
    try {
      const days = JSON.parse(rec.recurrence_days);
      if (Array.isArray(days)) freq = `weekly (${days.join(", ")})`;
    } catch {
      freq = `weekly (${rec.recurrence_days})`;
    }
  } else if (rec.recurrence_type === "monthly" && rec.recurrence_days) {
    freq = `monthly (day ${rec.recurrence_days})`;
  }
  const endPart = rec.end_date ? ` until ${rec.end_date}` : "";
  const status = rec.active ? "Active" : "Stopped";
  return `#${rec.id} ${rec.title} — ${freq} at ${rec.scheduled_time} IST${endPart} [${status}]`;
}
