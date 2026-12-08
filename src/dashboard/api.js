import { cancelPendingTaskNotifications } from "../database/notifications.js";
import { enqueueTaskReminder } from "../reminders/reminder-service.js";
import { createGoal, deleteGoal, listGoals, updateGoal } from "../database/goals.js";
import { deleteMemory, listMemories, saveMemory } from "../database/memories.js";
import {
  deleteRecurringTask,
  listRecurringTasks,
  updateRecurringTask
} from "../database/recurring.js";
import {
  exchangeLoginTokenForSession,
  revokeDashboardSession
} from "../database/sessions.js";
import { getOrCreateUserSettings, updateUserSettings } from "../database/settings.js";
import {
  cancelTask,
  completeTask,
  deleteTask,
  getTaskById,
  listTasks,
  updateTask
} from "../database/tasks.js";
import { computeAnalytics } from "../planner/weekly-report.js";
import { authenticateDashboardRequest } from "../security/authentication.js";
import {
  containsSensitiveData,
  parsePositiveIntId,
  sanitizeText,
  validateDurationMinutes,
  validateHHMM
} from "../security/validation.js";
import { createRecurringSchedule } from "../tasks/recurring-service.js";
import { createTaskWithConflictCheck } from "../tasks/task-service.js";
import {
  getISTDateString,
  getISTDayRangeUTC,
  getISTMonthRangeUTC,
  getISTWeekRangeUTC,
  isValidDateString,
  parseScheduledAtToUTCISO
} from "../utils/timezone.js";

function buildCorsHeaders(request, env) {
  const reqOrigin = request.headers.get("Origin");
  const requestUrlOrigin = new URL(request.url).origin;
  const configured = String(env?.ALLOWED_ORIGIN || "").trim();

  const headers = {
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store"
  };

  if (reqOrigin && (reqOrigin === requestUrlOrigin || (configured && reqOrigin === configured))) {
    headers["Access-Control-Allow-Origin"] = reqOrigin;
    headers["Access-Control-Allow-Credentials"] = "true";
  }

  return headers;
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders
    }
  });
}

async function readJsonBody(request) {
  try {
    const data = await request.json();
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    return data;
  } catch {
    return null;
  }
}

export async function handleDashboardApi(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();
  const corsHeaders = buildCorsHeaders(request, env);

  if (method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  // Public auth token exchange endpoint (exchanges one-time Telegram /dashboard token)
  if (method === "POST" && path === "/api/auth/exchange") {
    const body = await readJsonBody(request);
    const token = String(body?.token || "").trim();
    if (!token) {
      return jsonResponse({ error: "Login token is required." }, 400, corsHeaders);
    }

    const session = await exchangeLoginTokenForSession(env.DB, token);
    if (!session) {
      return jsonResponse(
        { error: "Invalid, used, or expired login token. Run /dashboard in Telegram to get a new one." },
        401,
        corsHeaders
      );
    }

    const isHttps = url.protocol === "https:";
    const cookieParts = [
      `pa_session=${encodeURIComponent(session.sessionToken)}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      "Max-Age=604800"
    ];
    if (isHttps) cookieParts.push("Secure");

    return jsonResponse(
      {
        ok: true,
        chatId: session.chatId,
        sessionToken: session.sessionToken,
        expiresAt: session.expiresAt
      },
      200,
      {
        ...corsHeaders,
        "Set-Cookie": cookieParts.join("; ")
      }
    );
  }

  // All remaining /api/* routes require authenticated session
  const auth = await authenticateDashboardRequest(request, env);
  if (!auth.ok) {
    return jsonResponse({ error: auth.error }, auth.status, corsHeaders);
  }

  const chatId = auth.chatId;

  if (method === "POST" && path === "/api/auth/logout") {
    await revokeDashboardSession(env.DB, auth.sessionId, chatId);
    return jsonResponse(
      { ok: true },
      200,
      {
        ...corsHeaders,
        "Set-Cookie": "pa_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"
      }
    );
  }

  if (method === "GET" && path === "/api/me") {
    return jsonResponse({ chatId, expiresAt: auth.expiresAt }, 200, corsHeaders);
  }

  // Overview
  if (method === "GET" && path === "/api/overview") {
    const now = new Date();
    const todayStr = getISTDateString(now);
    const [todayTasks, allPending, ongoingTasks, rejectedTasks, recurring, goals, weeklyStats, settings] =
      await Promise.all([
        listTasks(env.DB, chatId, { date: todayStr, status: "all", limit: 100 }),
        listTasks(env.DB, chatId, { status: "pending", limit: 200 }),
        listTasks(env.DB, chatId, { status: "ongoing", limit: 100 }),
        listTasks(env.DB, chatId, { status: "rejected", limit: 100 }),
        listRecurringTasks(env.DB, chatId, true),
        listGoals(env.DB, chatId, "active"),
        computeAnalytics(env.DB, chatId, getISTWeekRangeUTC(now, 0), now),
        getOrCreateUserSettings(env.DB, chatId)
      ]);

    return jsonResponse(
      {
        todayDate: todayStr,
        todayTasks,
        pendingTasks: allPending,
        ongoingTasks,
        pendingCount: allPending.length,
        ongoingCount: ongoingTasks.length,
        rejectedCount: rejectedTasks.length,
        activeRecurringCount: recurring.length,
        activeGoalsCount: goals.length,
        weeklyStats,
        settings
      },
      200,
      corsHeaders
    );
  }

  // Tasks collection
  if (path === "/api/tasks" && method === "GET") {
    const status = url.searchParams.get("status") || "all";
    const date = url.searchParams.get("date") || null;
    const search = url.searchParams.get("search") || null;
    const tasks = await listTasks(env.DB, chatId, {
      status,
      date: date && isValidDateString(date) ? date : null,
      search,
      limit: 200
    });
    return jsonResponse({ tasks }, 200, corsHeaders);
  }

  if (path === "/api/tasks" && method === "POST") {
    const body = await readJsonBody(request);
    if (!body?.title) {
      return jsonResponse({ error: "Task title is required." }, 400, corsHeaders);
    }

    let scheduledAt = null;
    if (body.scheduled_at) {
      scheduledAt = parseScheduledAtToUTCISO(String(body.scheduled_at));
      if (!scheduledAt) {
        return jsonResponse({ error: "Invalid scheduled_at date/time." }, 400, corsHeaders);
      }
    }

    const res = await createTaskWithConflictCheck(
      env.DB,
      chatId,
      {
        title: body.title,
        scheduledAt,
        durationMinutes: validateDurationMinutes(body.duration_minutes),
        category: body.category || null,
        notes: body.notes || null
      },
      { forceCreate: Boolean(body.force), allowPastWarning: false }
    );

    if (res.status === "conflict") {
      return jsonResponse(
        {
          conflict: true,
          conflicts: res.conflicts,
          message: "Schedule conflict detected. Pass force: true to keep both."
        },
        409,
        corsHeaders
      );
    }

    if (res.status !== "created") {
      return jsonResponse({ error: res.message || "Could not create task." }, 400, corsHeaders);
    }

    return jsonResponse({ task: res.task }, 201, corsHeaders);
  }

  // Single task
  const taskMatch = path.match(/^\/api\/tasks\/(\d+)$/);
  if (taskMatch) {
    const taskId = parsePositiveIntId(taskMatch[1]);
    if (!taskId) return jsonResponse({ error: "Invalid task ID" }, 400, corsHeaders);

    if (method === "PATCH") {
      const existing = await getTaskById(env.DB, chatId, taskId);
      if (!existing) return jsonResponse({ error: "Task not found" }, 404, corsHeaders);

      const body = await readJsonBody(request);
      if (!body) return jsonResponse({ error: "Invalid JSON body" }, 400, corsHeaders);

      if (body.status === "completed") {
        const completed = await completeTask(env.DB, chatId, taskId);
        if (!completed) {
          return jsonResponse({ error: "Task could not be completed." }, 400, corsHeaders);
        }
        await cancelPendingTaskNotifications(env.DB, taskId);
        return jsonResponse({ task: completed }, 200, corsHeaders);
      }
      if (body.status === "cancelled") {
        const cancelled = await cancelTask(env.DB, chatId, taskId);
        await cancelPendingTaskNotifications(env.DB, taskId);
        return jsonResponse({ task: cancelled }, 200, corsHeaders);
      }
      if (body.status === "ongoing" || body.status === "rejected") {
        await cancelPendingTaskNotifications(env.DB, taskId);
        const updatedStatus = await updateTask(env.DB, chatId, taskId, {
          status: body.status
        });
        return jsonResponse({ task: updatedStatus }, 200, corsHeaders);
      }

      let scheduledAt = undefined;
      if (body.snooze_minutes !== undefined) {
        const mins = Math.min(Math.max(Math.round(Number(body.snooze_minutes) || 15), 1), 10080);
        scheduledAt = new Date(Date.now() + mins * 60 * 1000).toISOString();
      } else if (body.scheduled_at !== undefined) {
        scheduledAt = body.scheduled_at
          ? parseScheduledAtToUTCISO(String(body.scheduled_at))
          : null;
        if (body.scheduled_at && !scheduledAt) {
          return jsonResponse({ error: "Invalid scheduled_at" }, 400, corsHeaders);
        }
      }

      if (scheduledAt) {
        await cancelPendingTaskNotifications(env.DB, taskId);
      }

      const updated = await updateTask(env.DB, chatId, taskId, {
        title: body.title,
        scheduledAt,
        durationMinutes: body.duration_minutes,
        category: body.category,
        notes: body.notes,
        status: body.snooze_minutes !== undefined ? "pending" : body.status,
        reminderSent: scheduledAt ? 0 : undefined
      });

      if (updated?.scheduled_at && updated.status === "pending" && scheduledAt) {
        const settings = await getOrCreateUserSettings(env.DB, chatId);
        await enqueueTaskReminder(env.DB, updated, settings, new Date());
      }

      return jsonResponse({ task: updated }, 200, corsHeaders);
    }

    if (method === "DELETE") {
      const deleted = await deleteTask(env.DB, chatId, taskId);
      if (!deleted) return jsonResponse({ error: "Task not found" }, 404, corsHeaders);
      return jsonResponse({ ok: true }, 200, corsHeaders);
    }
  }

  // Recurring tasks
  if (path === "/api/recurring" && method === "GET") {
    const items = await listRecurringTasks(env.DB, chatId, false);
    return jsonResponse({ recurring: items }, 200, corsHeaders);
  }

  if (path === "/api/recurring" && method === "POST") {
    const body = await readJsonBody(request);
    const title = sanitizeText(body?.title, 300, false);
    const type = String(body?.recurrence_type || "").toLowerCase();
    const time = validateHHMM(String(body?.scheduled_time || ""));
    if (!title || !["daily", "weekly", "monthly"].includes(type) || !time) {
      return jsonResponse({ error: "Invalid recurring task fields." }, 400, corsHeaders);
    }

    let recurrenceDays = null;
    if (type === "weekly") {
      const days = Array.isArray(body.recurrence_days)
        ? body.recurrence_days
        : String(body.recurrence_days || "mon,wed,fri").split(",");
      recurrenceDays = JSON.stringify(
        days.map((d) => String(d).trim().toLowerCase().slice(0, 3)).filter(Boolean)
      );
    } else if (type === "monthly") {
      recurrenceDays = String(Math.min(Math.max(Number(body.recurrence_days || 1), 1), 31));
    }

    const created = await createRecurringSchedule(env.DB, {
      chatId,
      title,
      recurrenceType: type,
      recurrenceDays,
      scheduledTime: time,
      startDate: body.start_date && isValidDateString(body.start_date) ? body.start_date : null,
      endDate: body.end_date && isValidDateString(body.end_date) ? body.end_date : null,
      durationMinutes: validateDurationMinutes(body.duration_minutes),
      category: body.category || null
    });

    return jsonResponse({ recurring: created }, 201, corsHeaders);
  }

  const recMatch = path.match(/^\/api\/recurring\/(\d+)$/);
  if (recMatch) {
    const recId = parsePositiveIntId(recMatch[1]);
    if (!recId) return jsonResponse({ error: "Invalid ID" }, 400, corsHeaders);

    if (method === "PATCH") {
      const body = await readJsonBody(request);
      const updated = await updateRecurringTask(env.DB, chatId, recId, {
        title: body?.title,
        active: body?.active,
        scheduledTime: body?.scheduled_time ? validateHHMM(body.scheduled_time) : undefined,
        endDate: body?.end_date !== undefined ? body.end_date : undefined,
        durationMinutes: body?.duration_minutes,
        category: body?.category
      });
      if (!updated) return jsonResponse({ error: "Recurring task not found" }, 404, corsHeaders);
      return jsonResponse({ recurring: updated }, 200, corsHeaders);
    }

    if (method === "DELETE") {
      const deleted = await deleteRecurringTask(env.DB, chatId, recId);
      if (!deleted) return jsonResponse({ error: "Recurring task not found" }, 404, corsHeaders);
      return jsonResponse({ ok: true }, 200, corsHeaders);
    }
  }

  // Goals
  if (path === "/api/goals" && method === "GET") {
    const goals = await listGoals(env.DB, chatId, "all");
    return jsonResponse({ goals }, 200, corsHeaders);
  }

  if (path === "/api/goals" && method === "POST") {
    const body = await readJsonBody(request);
    if (!body?.title) return jsonResponse({ error: "Goal title is required." }, 400, corsHeaders);
    const goal = await createGoal(env.DB, {
      chatId,
      title: body.title,
      description: body.description || null,
      targetDate: body.target_date || null
    });
    return jsonResponse({ goal }, 201, corsHeaders);
  }

  const goalMatch = path.match(/^\/api\/goals\/(\d+)$/);
  if (goalMatch) {
    const goalId = parsePositiveIntId(goalMatch[1]);
    if (!goalId) return jsonResponse({ error: "Invalid goal ID" }, 400, corsHeaders);

    if (method === "PATCH") {
      const body = await readJsonBody(request);
      const updated = await updateGoal(env.DB, chatId, goalId, {
        title: body?.title,
        description: body?.description,
        targetDate: body?.target_date,
        status: body?.status
      });
      if (!updated) return jsonResponse({ error: "Goal not found" }, 404, corsHeaders);
      return jsonResponse({ goal: updated }, 200, corsHeaders);
    }

    if (method === "DELETE") {
      const deleted = await deleteGoal(env.DB, chatId, goalId);
      if (!deleted) return jsonResponse({ error: "Goal not found" }, 404, corsHeaders);
      return jsonResponse({ ok: true }, 200, corsHeaders);
    }
  }

  // Analytics
  if (path === "/api/analytics" && method === "GET") {
    const now = new Date();
    const todayStr = getISTDateString(now);
    const dayRange = getISTDayRangeUTC(todayStr);

    const [daily, weekly, monthly] = await Promise.all([
      computeAnalytics(
        env.DB,
        chatId,
        { ...dayRange, startDate: todayStr, endDate: todayStr },
        now
      ),
      computeAnalytics(env.DB, chatId, getISTWeekRangeUTC(now, 0), now),
      computeAnalytics(env.DB, chatId, getISTMonthRangeUTC(now), now)
    ]);

    return jsonResponse({ daily, weekly, monthly }, 200, corsHeaders);
  }

  // Memories
  if (path === "/api/memories" && method === "GET") {
    const memories = await listMemories(env.DB, chatId);
    return jsonResponse({ memories }, 200, corsHeaders);
  }

  if (path === "/api/memories" && method === "POST") {
    const body = await readJsonBody(request);
    if (!body?.key || !body?.value) {
      return jsonResponse({ error: "Memory key and value required." }, 400, corsHeaders);
    }
    if (containsSensitiveData(body.key, body.value)) {
      return jsonResponse({ error: "Sensitive secrets cannot be saved in memory." }, 400, corsHeaders);
    }
    const saved = await saveMemory(env.DB, chatId, body.key, body.value);
    return jsonResponse({ memory: saved }, 201, corsHeaders);
  }

  const memMatch = path.match(/^\/api\/memories\/([^/]+)$/);
  if (memMatch && method === "DELETE") {
    const deleted = await deleteMemory(env.DB, chatId, decodeURIComponent(memMatch[1]));
    if (!deleted) return jsonResponse({ error: "Memory not found" }, 404, corsHeaders);
    return jsonResponse({ ok: true }, 200, corsHeaders);
  }

  // Settings
  if (path === "/api/settings" && method === "GET") {
    const settings = await getOrCreateUserSettings(env.DB, chatId);
    return jsonResponse({ settings }, 200, corsHeaders);
  }

  if (path === "/api/settings" && method === "PATCH") {
    const body = await readJsonBody(request);
    if (!body) return jsonResponse({ error: "Invalid JSON" }, 400, corsHeaders);
    const settings = await updateUserSettings(env.DB, chatId, body);
    return jsonResponse({ settings }, 200, corsHeaders);
  }

  return jsonResponse({ error: "Not found" }, 404, corsHeaders);
}
