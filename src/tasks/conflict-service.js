import { DEFAULT_TASK_DURATION_MINUTES } from "../config.js";
import { listPendingScheduledTasksForConflictCheck } from "../database/tasks.js";
import { formatIST } from "../utils/timezone.js";

export async function findScheduleConflicts(
  db,
  chatId,
  scheduledAtUTC,
  durationMinutes = DEFAULT_TASK_DURATION_MINUTES,
  excludeTaskId = null
) {
  if (!scheduledAtUTC) return [];
  const startMs = new Date(scheduledAtUTC).getTime();
  if (Number.isNaN(startMs)) return [];
  const endMs = startMs + durationMinutes * 60 * 1000;

  // Query pending tasks within +/- 12 hours to cover any long-duration overlap
  const windowStart = new Date(startMs - 12 * 3600 * 1000).toISOString();
  const windowEnd = new Date(endMs).toISOString();

  const candidates = await listPendingScheduledTasksForConflictCheck(
    db,
    chatId,
    windowStart,
    windowEnd,
    excludeTaskId
  );

  const conflicts = [];
  for (const task of candidates) {
    const tStart = new Date(task.scheduled_at).getTime();
    if (Number.isNaN(tStart)) continue;
    const tDur = Number(task.duration_minutes) || DEFAULT_TASK_DURATION_MINUTES;
    const tEnd = tStart + tDur * 60 * 1000;

    if (startMs < tEnd && tStart < endMs) {
      conflicts.push({
        id: task.id,
        title: task.title,
        scheduled_at: task.scheduled_at,
        duration_minutes: tDur
      });
    }
  }

  return conflicts;
}

export function formatConflictWarning(draftTitle, scheduledAtUTC, conflicts) {
  const lines = conflicts.map(
    (c) =>
      `• #${c.id} ${c.title} (${formatIST(c.scheduled_at)}, ${c.duration_minutes} min)`
  );

  return `⚠️ Schedule conflict detected for "${draftTitle}" at ${formatIST(scheduledAtUTC)}.\n\nIt overlaps with:\n${lines.join("\n")}\n\nReply "yes" to keep both, "no" to cancel, or tell me a different time.`;
}
