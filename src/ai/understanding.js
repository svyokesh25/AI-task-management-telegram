import { DEFAULT_TASK_DURATION_MINUTES } from "../config.js";
import {
  normalizeMemoryKey,
  parsePositiveIntId,
  sanitizeText,
  validateDurationMinutes,
  validateHHMM
} from "../security/validation.js";
import {
  getCurrentIST,
  getISTDateString,
  isValidDateString,
  parseScheduledAtToUTCISO
} from "../utils/timezone.js";
import { callGeminiJSON } from "./gemini.js";
import { buildNluSystemPrompt } from "./prompts.js";

const ALLOWED_ACTIONS = new Set([
  "chat",
  "create_tasks",
  "create_task", // backward compat normalization
  "list_tasks",
  "complete_task",
  "edit_task",
  "reschedule_task",
  "delete_task",
  "cancel_task",
  "create_recurring",
  "cancel_recurring",
  "remember",
  "forget_memory",
  "list_memories",
  "create_goal",
  "list_goals",
  "analytics",
  "confirm_pending",
  "cancel_pending"
]);

const VALID_WEEKDAYS = new Set(["sun", "mon", "tue", "wed", "thu", "fri", "sat"]);

function normalizeTaskDraft(rawTask) {
  if (!rawTask || typeof rawTask !== "object") return null;
  const title = sanitizeText(rawTask.title, 300, false);
  if (!title) return null;

  let scheduledAt = null;
  let invalidDate = false;
  if (rawTask.scheduled_at) {
    scheduledAt = parseScheduledAtToUTCISO(String(rawTask.scheduled_at));
    if (!scheduledAt) invalidDate = true;
  }

  return {
    title,
    scheduledAt,
    invalidDate,
    durationMinutes: validateDurationMinutes(
      rawTask.duration_minutes,
      DEFAULT_TASK_DURATION_MINUTES
    ),
    category: rawTask.category
      ? sanitizeText(rawTask.category, 60, false).toLowerCase()
      : null
  };
}

function normalizeRecurringDraft(raw, now = new Date()) {
  if (!raw || typeof raw !== "object") return null;
  const title = sanitizeText(raw.title, 300, false);
  const type = String(raw.recurrence_type || "").trim().toLowerCase();
  const scheduledTime = validateHHMM(String(raw.scheduled_time || ""));

  if (!title || !scheduledTime) return null;
  if (!["daily", "weekly", "weekdays", "monthly"].includes(type)) return null;

  const startDate =
    raw.start_date && isValidDateString(String(raw.start_date))
      ? String(raw.start_date)
      : getISTDateString(now);

  const endDate =
    raw.end_date && isValidDateString(String(raw.end_date))
      ? String(raw.end_date)
      : null;

  let recurrenceDays = null;
  if (type === "weekly" || type === "weekdays") {
    const arr = Array.isArray(raw.recurrence_days)
      ? raw.recurrence_days
      : String(raw.recurrence_days || "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
    const cleaned = arr
      .map((d) => String(d).trim().toLowerCase().slice(0, 3))
      .filter((d) => VALID_WEEKDAYS.has(d));
    if (!cleaned.length && type === "weekdays") {
      recurrenceDays = JSON.stringify(["mon", "tue", "wed", "thu", "fri"]);
    } else if (cleaned.length) {
      recurrenceDays = JSON.stringify([...new Set(cleaned)]);
    } else {
      return null;
    }
  } else if (type === "monthly") {
    const dayNum = Number(
      Array.isArray(raw.recurrence_days)
        ? raw.recurrence_days[0]
        : raw.recurrence_days || startDate.slice(8, 10)
    );
    if (!Number.isInteger(dayNum) || dayNum < 1 || dayNum > 31) return null;
    recurrenceDays = String(dayNum);
  }

  return {
    title,
    recurrenceType: type === "weekdays" ? "weekly" : type,
    recurrenceDays,
    scheduledTime,
    startDate,
    endDate,
    durationMinutes: validateDurationMinutes(
      raw.duration_minutes,
      DEFAULT_TASK_DURATION_MINUTES
    ),
    category: raw.category
      ? sanitizeText(raw.category, 60, false).toLowerCase()
      : null
  };
}

export function validateAndNormalizeNluResult(parsed, now = new Date()) {
  if (!parsed || typeof parsed !== "object" || !ALLOWED_ACTIONS.has(parsed.action)) {
    return {
      action: "chat",
      response: "I couldn't understand that request clearly. Could you rephrase it?"
    };
  }

  let action = parsed.action;

  if (action === "create_task") {
    action = "create_tasks";
    const single = normalizeTaskDraft({
      title: parsed.title,
      scheduled_at: parsed.scheduled_at,
      duration_minutes: parsed.duration_minutes,
      category: parsed.category
    });
    return {
      action,
      tasks: single ? [single] : [],
      response: parsed.response ? sanitizeText(parsed.response, 4000, true) : null
    };
  }

  if (action === "create_tasks") {
    const rawList = Array.isArray(parsed.tasks) ? parsed.tasks : [];
    const tasks = rawList
      .slice(0, 15)
      .map(normalizeTaskDraft)
      .filter(Boolean);
    if (!tasks.length && parsed.title) {
      const single = normalizeTaskDraft(parsed);
      if (single) tasks.push(single);
    }
    return {
      action: "create_tasks",
      tasks,
      response: parsed.response ? sanitizeText(parsed.response, 4000, true) : null
    };
  }

  if (action === "list_tasks") {
    const filter = ["all", "pending", "completed", "today", "tomorrow"].includes(
      parsed.filter
    )
      ? parsed.filter
      : "pending";
    return {
      action,
      filter,
      search: parsed.search ? sanitizeText(parsed.search, 100, false) : null
    };
  }

  if (
    ["complete_task", "edit_task", "reschedule_task", "delete_task", "cancel_task"].includes(
      action
    )
  ) {
    return {
      action,
      taskId: parsed.task_id ? parsePositiveIntId(parsed.task_id) : null,
      taskQuery: parsed.task_query ? sanitizeText(parsed.task_query, 200, false) : null,
      title: parsed.title ? sanitizeText(parsed.title, 300, false) : null,
      scheduledAt: parsed.scheduled_at
        ? parseScheduledAtToUTCISO(String(parsed.scheduled_at))
        : null,
      durationMinutes:
        parsed.duration_minutes !== null && parsed.duration_minutes !== undefined
          ? validateDurationMinutes(parsed.duration_minutes)
          : undefined,
      category:
        parsed.category !== undefined && parsed.category !== null
          ? sanitizeText(parsed.category, 60, false).toLowerCase()
          : undefined
    };
  }

  if (action === "create_recurring") {
    const recurring = normalizeRecurringDraft(parsed.recurring, now);
    return {
      action,
      recurring
    };
  }

  if (action === "cancel_recurring") {
    return {
      action,
      recurringId: parsed.recurring_id ? parsePositiveIntId(parsed.recurring_id) : null,
      taskQuery: parsed.task_query ? sanitizeText(parsed.task_query, 200, false) : null
    };
  }

  if (action === "remember") {
    return {
      action,
      memoryKey: normalizeMemoryKey(parsed.memory_key),
      memoryValue: parsed.memory_value
        ? sanitizeText(parsed.memory_value, 1000, false)
        : null
    };
  }

  if (action === "forget_memory") {
    return {
      action,
      memoryKey: normalizeMemoryKey(parsed.memory_key)
    };
  }

  if (action === "create_goal") {
    const goal =
      parsed.goal && typeof parsed.goal === "object"
        ? {
            title: sanitizeText(parsed.goal.title, 200, false),
            description: parsed.goal.description
              ? sanitizeText(parsed.goal.description, 1000, true)
              : null,
            targetDate:
              parsed.goal.target_date && isValidDateString(String(parsed.goal.target_date))
                ? String(parsed.goal.target_date)
                : null
          }
        : null;
    return { action, goal };
  }

  if (action === "analytics") {
    const period = ["daily", "weekly", "monthly"].includes(parsed.analytics_period)
      ? parsed.analytics_period
      : "weekly";
    return { action, period };
  }

  return {
    action,
    response: parsed.response ? sanitizeText(parsed.response, 4000, true) : null
  };
}

export async function understandMessage(
  env,
  {
    history,
    memories,
    pendingTasksSummary,
    activeRecurringSummary,
    activeStateSummary,
    now = new Date()
  }
) {
  const systemPrompt = buildNluSystemPrompt({
    nowIST: getCurrentIST(now),
    memories,
    pendingTasksSummary,
    activeRecurringSummary,
    activeStateSummary
  });

  const parsed = await callGeminiJSON(env, {
    systemInstruction: {
      parts: [{ text: systemPrompt }]
    },
    contents: history,
    generationConfig: {
      temperature: 0.25,
      responseMimeType: "application/json"
    }
  });

  return validateAndNormalizeNluResult(parsed, now);
}
