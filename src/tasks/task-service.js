import { cancelPendingTaskNotifications } from "../database/notifications.js";
import { getOrCreateUserSettings } from "../database/settings.js";
import { clearConversationState, setConversationState } from "../database/state.js";
import {
  cancelTask,
  completeTask,
  createTask,
  deleteTask,
  findBestMatchingPendingTask,
  getTaskById,
  listTasks,
  updateTask
} from "../database/tasks.js";
import { enqueueTaskReminder } from "../reminders/reminder-service.js";
import { logInfo } from "../utils/logging.js";
import {
  formatIST,
  getISTDateString,
  getTomorrowISTDateString
} from "../utils/timezone.js";
import { findScheduleConflicts, formatConflictWarning } from "./conflict-service.js";

export async function createTaskWithConflictCheck(
  db,
  chatId,
  draft,
  options = {}
) {
  const {
    forceCreate = false,
    now = new Date(),
    allowPastWarning = true
  } = options;

  const settings = await getOrCreateUserSettings(db, chatId);
  const durationMinutes =
    draft.durationMinutes ?? settings.default_task_duration_minutes;

  if (draft.invalidDate) {
    return {
      status: "invalid_date",
      message: `I understood "${draft.title}", but couldn't parse its date or time.`
    };
  }

  if (draft.scheduledAt) {
    const scheduledMs = new Date(draft.scheduledAt).getTime();
    if (allowPastWarning && scheduledMs <= now.getTime()) {
      return {
        status: "past_time",
        message: `The time for "${draft.title}" (${formatIST(draft.scheduledAt)}) is in the past. Please provide a future date and time.`
      };
    }

    if (!forceCreate) {
      const conflicts = await findScheduleConflicts(
        db,
        chatId,
        draft.scheduledAt,
        durationMinutes
      );
      if (conflicts.length > 0) {
        return {
          status: "conflict",
          conflicts,
          draft: { ...draft, durationMinutes }
        };
      }
    }
  }

  const created = await createTask(db, {
    chatId,
    title: draft.title,
    scheduledAt: draft.scheduledAt || null,
    durationMinutes,
    category: draft.category || null,
    notes: draft.notes || null
  });

  if (created?.scheduled_at) {
    await enqueueTaskReminder(db, created, settings, now);
  }

  logInfo("task.created", {
    chatId,
    taskId: created.id,
    hasSchedule: Boolean(created.scheduled_at)
  });

  return {
    status: "created",
    task: created
  };
}

export async function createMultipleTasksFromDrafts(
  db,
  chatId,
  drafts,
  options = {}
) {
  const now = options.now || new Date();
  const created = [];
  const conflicts = [];
  const errors = [];

  for (const draft of drafts) {
    const res = await createTaskWithConflictCheck(db, chatId, draft, {
      forceCreate: Boolean(options.forceCreate),
      now
    });
    if (res.status === "created") {
      created.push(res.task);
    } else if (res.status === "conflict") {
      conflicts.push(res);
    } else {
      errors.push(res.message);
    }
  }

  if (conflicts.length > 0) {
    // Save pending conflict drafts for user confirmation
    await setConversationState(db, chatId, "conflict_confirm", {
      drafts: conflicts.map((c) => c.draft)
    });
  } else {
    await clearConversationState(db, chatId);
  }

  const lines = [];
  if (created.length) {
    lines.push(
      created.length === 1
        ? `✅ Task created:`
        : `✅ Created ${created.length} tasks:`
    );
    for (const t of created) {
      const timeStr = t.scheduled_at
        ? ` — ${formatIST(t.scheduled_at)} (${t.duration_minutes} min)`
        : " (no reminder time set)";
      lines.push(`• #${t.id} ${t.title}${timeStr}`);
    }
  }

  if (conflicts.length) {
    for (const c of conflicts) {
      lines.push(
        formatConflictWarning(c.draft.title, c.draft.scheduledAt, c.conflicts)
      );
    }
  }

  if (errors.length) {
    lines.push(...errors);
  }

  const replyMarkup =
    conflicts.length > 0
      ? {
          inline_keyboard: [
            [
              { text: "✅ Keep both", callback_data: "conflict:confirm" },
              { text: "❌ Cancel", callback_data: "conflict:cancel" }
            ]
          ]
        }
      : undefined;

  return {
    created,
    conflicts,
    errors,
    message: lines.join("\n\n") || "No tasks were created.",
    replyMarkup
  };
}

export async function resolveTaskTarget(db, chatId, { taskId, taskQuery }) {
  if (taskId) {
    const task = await getTaskById(db, chatId, taskId);
    return task ? { task } : { notFound: true };
  }
  if (!taskQuery) {
    return { notFound: true };
  }
  const matches = await findBestMatchingPendingTask(db, chatId, taskQuery);
  if (!matches.length) return { notFound: true };
  if (matches.length > 1) return { ambiguous: matches };
  return { task: matches[0] };
}

export async function completeTaskWithMessage(db, chatId, target) {
  const resolved = await resolveTaskTarget(db, chatId, target);
  if (resolved.notFound) {
    return "I couldn't find a matching pending task.";
  }
  if (resolved.ambiguous) {
    const list = resolved.ambiguous
      .slice(0, 5)
      .map((t) => `• #${t.id} ${t.title}`)
      .join("\n");
    return `Multiple pending tasks match that. Please specify the ID:\n${list}`;
  }

  const completed = await completeTask(db, chatId, resolved.task.id);
  if (!completed) {
    return `Task #${resolved.task.id} is already completed or not found.`;
  }
  await cancelPendingTaskNotifications(db, completed.id);
  return `✅ Completed #${completed.id}: ${completed.title}`;
}

export async function cancelTaskWithMessage(db, chatId, target) {
  const resolved = await resolveTaskTarget(db, chatId, target);
  if (resolved.notFound) return "I couldn't find a matching pending task.";
  if (resolved.ambiguous) {
    const list = resolved.ambiguous
      .slice(0, 5)
      .map((t) => `• #${t.id} ${t.title}`)
      .join("\n");
    return `Multiple tasks match that. Please specify the ID:\n${list}`;
  }

  const cancelled = await cancelTask(db, chatId, resolved.task.id);
  if (!cancelled) return `Task #${resolved.task.id} could not be cancelled.`;
  await cancelPendingTaskNotifications(db, cancelled.id);
  return `🚫 Cancelled #${cancelled.id}: ${cancelled.title}`;
}

export async function deleteTaskWithMessage(db, chatId, target) {
  let taskId = target.taskId;
  if (!taskId && target.taskQuery) {
    const all = await listTasks(db, chatId, { search: target.taskQuery, limit: 10 });
    if (!all.length) return "I couldn't find a matching task to delete.";
    if (all.length > 1) {
      const list = all.slice(0, 5).map((t) => `• #${t.id} ${t.title}`).join("\n");
      return `Multiple tasks match that. Please specify the ID:\n${list}`;
    }
    taskId = all[0].id;
  }

  if (!taskId) return "Please specify a valid task ID.";
  await cancelPendingTaskNotifications(db, taskId);
  const deleted = await deleteTask(db, chatId, taskId);
  return deleted ? `🗑️ Task #${taskId} deleted.` : `Task #${taskId} was not found.`;
}

export async function rescheduleTaskWithCheck(
  db,
  chatId,
  target,
  newScheduledAtUTC,
  options = {}
) {
  const now = options.now || new Date();
  if (!newScheduledAtUTC) {
    return { message: "Please provide a valid new date and time." };
  }
  if (new Date(newScheduledAtUTC).getTime() <= now.getTime()) {
    return { message: "The new time is in the past. Please choose a future time." };
  }

  const resolved = await resolveTaskTarget(db, chatId, target);
  if (resolved.notFound) return { message: "I couldn't find that pending task." };
  if (resolved.ambiguous) {
    const list = resolved.ambiguous
      .slice(0, 5)
      .map((t) => `• #${t.id} ${t.title}`)
      .join("\n");
    return { message: `Multiple tasks match that. Please specify the ID:\n${list}` };
  }

  const task = resolved.task;
  if (!options.force) {
    const conflicts = await findScheduleConflicts(
      db,
      chatId,
      newScheduledAtUTC,
      task.duration_minutes,
      task.id
    );
    if (conflicts.length > 0) {
      await setConversationState(db, chatId, "reschedule_confirm", {
        taskId: task.id,
        title: task.title,
        scheduledAt: newScheduledAtUTC,
        durationMinutes: task.duration_minutes
      });
      return {
        message: formatConflictWarning(task.title, newScheduledAtUTC, conflicts),
        replyMarkup: {
          inline_keyboard: [
            [
              { text: "✅ Reschedule anyway", callback_data: "conflict:confirm" },
              { text: "❌ Cancel", callback_data: "conflict:cancel" }
            ]
          ]
        }
      };
    }
  }

  await cancelPendingTaskNotifications(db, task.id);
  const updated = await updateTask(db, chatId, task.id, {
    scheduledAt: newScheduledAtUTC,
    status: "pending",
    reminderSent: 0,
    followUpStatus: "none"
  });
  const settings = await getOrCreateUserSettings(db, chatId);
  await enqueueTaskReminder(db, updated, settings, now);

  return {
    message: `📅 Rescheduled #${updated.id} "${updated.title}" to ${formatIST(updated.scheduled_at)}.`
  };
}

export async function editTaskWithMessage(db, chatId, target, updates, now = new Date()) {
  const resolved = await resolveTaskTarget(db, chatId, target);
  if (resolved.notFound) return "I couldn't find that task.";
  if (resolved.ambiguous) {
    const list = resolved.ambiguous
      .slice(0, 5)
      .map((t) => `• #${t.id} ${t.title}`)
      .join("\n");
    return `Multiple tasks match that. Please specify the ID:\n${list}`;
  }

  const task = resolved.task;
  if (updates.scheduledAt) {
    await cancelPendingTaskNotifications(db, task.id);
  }
  const updated = await updateTask(db, chatId, task.id, updates);
  if (updated.scheduled_at && updated.status === "pending" && updates.scheduledAt) {
    const settings = await getOrCreateUserSettings(db, chatId);
    await enqueueTaskReminder(db, updated, settings, now);
  }

  const timePart = updated.scheduled_at
    ? ` | ${formatIST(updated.scheduled_at)}`
    : "";
  return `✏️ Updated #${updated.id}: ${updated.title}${timePart} (${updated.duration_minutes} min)`;
}

export async function formatTaskListMessage(db, chatId, filter = "pending", search = null, now = new Date()) {
  const queryOpts = { limit: 30 };
  let heading = "Your tasks";

  if (filter === "today") {
    queryOpts.date = getISTDateString(now);
    queryOpts.status = "all";
    heading = `Today's tasks (${queryOpts.date})`;
  } else if (filter === "tomorrow") {
    queryOpts.date = getTomorrowISTDateString(now);
    queryOpts.status = "all";
    heading = `Tomorrow's tasks (${queryOpts.date})`;
  } else if (filter === "completed") {
    queryOpts.status = "completed";
    heading = "Completed tasks";
  } else if (filter === "all") {
    queryOpts.status = "all";
    heading = "All tasks";
  } else {
    queryOpts.status = "pending";
    heading = "Pending tasks";
  }

  if (search) {
    queryOpts.search = search;
    heading += ` matching "${search}"`;
  }

  const tasks = await listTasks(db, chatId, queryOpts);
  if (!tasks.length) {
    return `${heading}:\n\nNo tasks found.`;
  }

  const lines = tasks.map((t) => {
    const icon =
      t.status === "completed" ? "✅" : t.status === "cancelled" ? "🚫" : "⏳";
    const time = t.scheduled_at ? `\n   ⏰ ${formatIST(t.scheduled_at)} (${t.duration_minutes}m)` : "";
    const cat = t.category ? ` [${t.category}]` : "";
    return `${icon} #${t.id} ${t.title}${cat}${time}`;
  });

  return `${heading}:\n\n${lines.join("\n\n")}`;
}
