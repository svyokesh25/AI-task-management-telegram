import { createGoal, listGoals, updateGoal } from "../database/goals.js";
import {
  deleteAllMemories,
  deleteMemory,
  saveMemory
} from "../database/memories.js";
import { listRecurringTasks } from "../database/recurring.js";
import { issueDashboardLoginToken } from "../database/sessions.js";
import { getOrCreateUserSettings, updateUserSettings } from "../database/settings.js";
import { getProductivitySummaryText } from "../planner/weekly-report.js";
import {
  containsSensitiveData,
  normalizeMemoryKey,
  parseFlexibleDateTimeInput,
  parsePositiveIntId,
  sanitizeText,
  validateDurationMinutes,
  validateHHMM
} from "../security/validation.js";
import {
  createRecurringSchedule,
  formatRecurringDescription,
  stopRecurringByIdOrQuery
} from "../tasks/recurring-service.js";
import {
  cancelTaskWithMessage,
  completeTaskWithMessage,
  createMultipleTasksFromDrafts,
  deleteTaskWithMessage,
  editTaskWithMessage,
  formatTaskListMessage,
  rescheduleTaskWithCheck
} from "../tasks/task-service.js";
import { isValidDateString } from "../utils/timezone.js";
import {
  formatMemoriesList,
  processNaturalLanguageMessage,
  replyAndSave
} from "./messages.js";

function getHelpText() {
  return `🤖 PERSONAL AI ASSISTANT

TASKS
/add <title> [| date/time | duration_min]
/tasks [all|pending|completed]
/today - Today's schedule
/tomorrow - Tomorrow's schedule
/done <id> - Mark task completed
/edit <id> | <new title>
/reschedule <id> | <new date/time>
/cancel <id> - Cancel a pending task
/delete <id> - Delete a task
/search <keyword> - Search tasks

RECURRING
/repeat - List recurring tasks
/repeat stop <id> - Stop a recurring task
/repeat daily|weekly|monthly | <HH:MM or 7pm> | <title> [| mon,wed,fri or end_date]

MEMORY
/memory - View saved memories
/remember <key> | <value>
/forget <key> - Delete one memory
/forget - Delete all memories

PLANNING, GOALS & ANALYTICS
/stats - Daily productivity summary
/weekly - Weekly productivity report
/monthly - Monthly productivity report
/goals - View goals
/goal add <title> [| YYYY-MM-DD]
/goal done <id>
/settings - View or update reminder/planner settings
/dashboard - Open secure web dashboard

NATURAL LANGUAGE & VOICE
Send text or voice messages naturally:
• "Tomorrow study Python at 9 PM and gym at 7 PM"
• "Every Monday, Wednesday and Friday remind me to study at 9 PM"
• "Move my gym session to 8 PM"
• "Remember that I prefer Python"`;
}

export async function handleSlashCommand(env, chatId, userMessage, ctx, options = {}) {
  const [rawCmd, ...restParts] = userMessage.split(/\s+/);
  const cmd = rawCmd.split("@")[0].toLowerCase();
  const argText = userMessage.slice(rawCmd.length).trim();

  switch (cmd) {
    case "/start":
      await replyAndSave(
        env,
        chatId,
        `Hello! I'm your Personal AI Assistant.\n\nI can understand natural text & voice messages, remember your preferences, manage single & recurring tasks, detect schedule conflicts, send smart reminders, and help plan your day.\n\nType /help to see commands, or /dashboard to open the web dashboard.`
      );
      return true;

    case "/help":
      await replyAndSave(env, chatId, getHelpText());
      return true;

    case "/memory": {
      const msg = await formatMemoriesList(env.DB, chatId);
      await replyAndSave(env, chatId, msg);
      return true;
    }

    case "/remember": {
      if (!argText) {
        await replyAndSave(env, chatId, "Use: /remember key | value\nExample: /remember preferred_language | Python");
        return true;
      }
      const sep = argText.indexOf("|");
      if (sep === -1) {
        await replyAndSave(env, chatId, "Use: /remember key | value");
        return true;
      }
      const key = normalizeMemoryKey(argText.slice(0, sep));
      const value = sanitizeText(argText.slice(sep + 1), 1000, false);
      if (!key || !value) {
        await replyAndSave(env, chatId, "Both memory key and value are required.");
        return true;
      }
      if (containsSensitiveData(key, value)) {
        await replyAndSave(env, chatId, "For security, I cannot store passwords, API keys, or secrets in memory.");
        return true;
      }
      const saved = await saveMemory(env.DB, chatId, key, value);
      await replyAndSave(env, chatId, `🧠 Memory saved:\n${saved.key}: ${saved.value}`);
      return true;
    }

    case "/forget": {
      if (!argText) {
        await deleteAllMemories(env.DB, chatId);
        await replyAndSave(env, chatId, "All saved memories have been deleted. Your tasks and conversation history are unchanged.");
        return true;
      }
      const key = normalizeMemoryKey(argText);
      if (!key) {
        await replyAndSave(env, chatId, "Please provide a valid memory key.");
        return true;
      }
      const deleted = await deleteMemory(env.DB, chatId, key);
      await replyAndSave(
        env,
        chatId,
        deleted ? `Memory "${key}" deleted.` : `I couldn't find the memory "${key}".`
      );
      return true;
    }

    case "/add": {
      if (!argText) {
        await replyAndSave(env, chatId, "Use: /add Task title\nor: /add Task title | tomorrow 7pm | 45");
        return true;
      }
      const parts = argText.split("|").map((p) => p.trim());
      const title = sanitizeText(parts[0], 300, false);
      let scheduledAt = null;
      let invalidDate = false;
      if (parts[1]) {
        scheduledAt = parseFlexibleDateTimeInput(parts[1]);
        if (!scheduledAt) invalidDate = true;
      }
      const durationMinutes = parts[2]
        ? validateDurationMinutes(parts[2])
        : undefined;

      const res = await createMultipleTasksFromDrafts(env.DB, chatId, [
        { title, scheduledAt, invalidDate, durationMinutes }
      ]);
      await replyAndSave(env, chatId, res.message, { reply_markup: res.replyMarkup });
      return true;
    }

    case "/tasks": {
      const sub = (restParts[0] || "pending").toLowerCase();
      if (sub === "search" && restParts.length > 1) {
        const msg = await formatTaskListMessage(env.DB, chatId, "all", restParts.slice(1).join(" "));
        await replyAndSave(env, chatId, msg);
        return true;
      }
      const filter = ["all", "pending", "completed", "today", "tomorrow"].includes(sub)
        ? sub
        : "pending";
      const msg = await formatTaskListMessage(env.DB, chatId, filter);
      await replyAndSave(env, chatId, msg);
      return true;
    }

    case "/today": {
      const msg = await formatTaskListMessage(env.DB, chatId, "today");
      await replyAndSave(env, chatId, msg);
      return true;
    }

    case "/tomorrow": {
      const msg = await formatTaskListMessage(env.DB, chatId, "tomorrow");
      await replyAndSave(env, chatId, msg);
      return true;
    }

    case "/search": {
      if (!argText) {
        await replyAndSave(env, chatId, "Use: /search <keyword>");
        return true;
      }
      const msg = await formatTaskListMessage(env.DB, chatId, "all", argText);
      await replyAndSave(env, chatId, msg);
      return true;
    }

    case "/done": {
      const id = parsePositiveIntId(argText);
      if (!id) {
        await replyAndSave(env, chatId, "Use: /done <task ID>");
        return true;
      }
      const msg = await completeTaskWithMessage(env.DB, chatId, { taskId: id });
      await replyAndSave(env, chatId, msg);
      return true;
    }

    case "/cancel": {
      const id = parsePositiveIntId(argText);
      if (!id) {
        await replyAndSave(env, chatId, "Use: /cancel <task ID>");
        return true;
      }
      const msg = await cancelTaskWithMessage(env.DB, chatId, { taskId: id });
      await replyAndSave(env, chatId, msg);
      return true;
    }

    case "/delete": {
      const id = parsePositiveIntId(argText);
      if (!id) {
        await replyAndSave(env, chatId, "Use: /delete <task ID>");
        return true;
      }
      const msg = await deleteTaskWithMessage(env.DB, chatId, { taskId: id });
      await replyAndSave(env, chatId, msg);
      return true;
    }

    case "/edit": {
      if (!argText) {
        await replyAndSave(env, chatId, "Use: /edit <ID> | <new title>");
        return true;
      }
      let id = null;
      let newTitle = "";
      if (argText.includes("|")) {
        const [idPart, titlePart] = argText.split("|");
        id = parsePositiveIntId(idPart);
        newTitle = sanitizeText(titlePart, 300, false);
      } else {
        const spaceIdx = argText.indexOf(" ");
        if (spaceIdx > 0) {
          id = parsePositiveIntId(argText.slice(0, spaceIdx));
          newTitle = sanitizeText(argText.slice(spaceIdx + 1), 300, false);
        }
      }
      if (!id || !newTitle) {
        await replyAndSave(env, chatId, "Use: /edit <ID> | <new title>");
        return true;
      }
      const msg = await editTaskWithMessage(env.DB, chatId, { taskId: id }, { title: newTitle });
      await replyAndSave(env, chatId, msg);
      return true;
    }

    case "/reschedule": {
      if (!argText) {
        await replyAndSave(env, chatId, "Use: /reschedule <ID> | <new date/time>\nExample: /reschedule 5 | tomorrow 8pm");
        return true;
      }
      let id = null;
      let whenStr = "";
      if (argText.includes("|")) {
        const [idPart, timePart] = argText.split("|");
        id = parsePositiveIntId(idPart);
        whenStr = timePart.trim();
      } else {
        const spaceIdx = argText.indexOf(" ");
        if (spaceIdx > 0) {
          id = parsePositiveIntId(argText.slice(0, spaceIdx));
          whenStr = argText.slice(spaceIdx + 1).trim();
        }
      }
      if (!id || !whenStr) {
        await replyAndSave(env, chatId, "Use: /reschedule <ID> | <new date/time>");
        return true;
      }
      const newUTC = parseFlexibleDateTimeInput(whenStr);
      if (!newUTC) {
        await replyAndSave(env, chatId, "I couldn't understand that date/time. Try e.g. \"tomorrow 8pm\" or \"2026-12-10 20:00\".");
        return true;
      }
      const res = await rescheduleTaskWithCheck(env.DB, chatId, { taskId: id }, newUTC);
      await replyAndSave(env, chatId, res.message, { reply_markup: res.replyMarkup });
      return true;
    }

    case "/repeat": {
      if (!argText) {
        const rules = await listRecurringTasks(env.DB, chatId, false);
        const msg = rules.length
          ? "🔁 Your recurring tasks:\n\n" + rules.map(formatRecurringDescription).join("\n")
          : "No recurring tasks yet.\n\nExample: \"Remind me to go to the gym every day at 7 PM\" or /repeat daily | 07:00 | Gym";
        await replyAndSave(env, chatId, msg);
        return true;
      }

      if (argText.toLowerCase().startsWith("stop ")) {
        const target = argText.slice(5).trim();
        const id = parsePositiveIntId(target);
        const res = await stopRecurringByIdOrQuery(env.DB, chatId, {
          recurringId: id,
          taskQuery: id ? null : target
        });
        await replyAndSave(
          env,
          chatId,
          res.found
            ? `🛑 Stopped recurring task #${res.recurring.id}: ${res.recurring.title}`
            : `I couldn't find an active recurring task matching "${target}".`
        );
        return true;
      }

      if (argText.includes("|")) {
        const parts = argText.split("|").map((p) => p.trim());
        const freq = (parts[0] || "").toLowerCase();
        const parsedTime = parseFlexibleDateTimeInput(parts[1] || "");
        let hhmm = validateHHMM(parts[1] || "");
        if (!hhmm && parsedTime) {
          // extract IST HH:MM from parsed UTC
          const istDate = new Date(new Date(parsedTime).getTime() + 330 * 60000);
          hhmm = `${String(istDate.getUTCHours()).padStart(2, "0")}:${String(istDate.getUTCMinutes()).padStart(2, "0")}`;
        }
        const title = sanitizeText(parts[2], 300, false);
        const extra = parts[3] || null;
        if (!["daily", "weekly", "monthly"].includes(freq) || !hhmm || !title) {
          await replyAndSave(env, chatId, "Use: /repeat daily|weekly|monthly | <HH:MM> | <title> [| mon,wed,fri or day or YYYY-MM-DD]");
          return true;
        }
        let recurrenceDays = null;
        let endDate = null;
        if (freq === "weekly") {
          recurrenceDays = JSON.stringify(
            (extra || "mon,wed,fri")
              .split(",")
              .map((d) => d.trim().toLowerCase().slice(0, 3))
              .filter(Boolean)
          );
        } else if (freq === "monthly") {
          recurrenceDays = String(Number(extra || "1") || 1);
        } else if (extra && isValidDateString(extra)) {
          endDate = extra;
        }
        if (parts[4] && isValidDateString(parts[4])) {
          endDate = parts[4];
        }

        const created = await createRecurringSchedule(env.DB, {
          chatId,
          title,
          recurrenceType: freq,
          recurrenceDays,
          scheduledTime: hhmm,
          endDate
        });
        await replyAndSave(env, chatId, `🔁 Recurring task created:\n${formatRecurringDescription(created)}`);
        return true;
      }

      // Natural language /repeat ...
      await processNaturalLanguageMessage(env, chatId, `Create recurring task: ${argText}`, ctx);
      return true;
    }

    case "/stats": {
      const msg = await getProductivitySummaryText(env.DB, chatId, "daily");
      await replyAndSave(env, chatId, msg);
      return true;
    }

    case "/weekly": {
      const msg = await getProductivitySummaryText(env.DB, chatId, "weekly");
      await replyAndSave(env, chatId, msg);
      return true;
    }

    case "/monthly": {
      const msg = await getProductivitySummaryText(env.DB, chatId, "monthly");
      await replyAndSave(env, chatId, msg);
      return true;
    }

    case "/goals": {
      const goals = await listGoals(env.DB, chatId, "all");
      const msg = goals.length
        ? "🎯 Your goals:\n\n" +
          goals
            .map(
              (g) =>
                `${g.status === "completed" ? "✅" : "🎯"} #${g.id} ${g.title}${g.target_date ? ` (target: ${g.target_date})` : ""}`
            )
            .join("\n")
        : "You have no goals yet. Use /goal add <title> [| YYYY-MM-DD].";
      await replyAndSave(env, chatId, msg);
      return true;
    }

    case "/goal": {
      if (argText.toLowerCase().startsWith("add ")) {
        const rest = argText.slice(4).trim();
        const [titlePart, datePart] = rest.split("|").map((s) => s.trim());
        if (!titlePart) {
          await replyAndSave(env, chatId, "Use: /goal add <title> [| YYYY-MM-DD]");
          return true;
        }
        const goal = await createGoal(env.DB, {
          chatId,
          title: titlePart,
          targetDate: datePart || null
        });
        await replyAndSave(env, chatId, `🎯 Goal #${goal.id} added: ${goal.title}`);
        return true;
      }
      if (argText.toLowerCase().startsWith("done ")) {
        const id = parsePositiveIntId(argText.slice(5));
        if (!id) {
          await replyAndSave(env, chatId, "Use: /goal done <goal ID>");
          return true;
        }
        const updated = await updateGoal(env.DB, chatId, id, { status: "completed" });
        await replyAndSave(
          env,
          chatId,
          updated ? `✅ Goal #${updated.id} completed!` : `Goal #${id} not found.`
        );
        return true;
      }
      await replyAndSave(env, chatId, "Use: /goals, /goal add <title> [| YYYY-MM-DD], or /goal done <id>");
      return true;
    }

    case "/settings": {
      if (!argText) {
        const s = await getOrCreateUserSettings(env.DB, chatId);
        await replyAndSave(
          env,
          chatId,
          `⚙️ Settings (${s.timezone}):\n` +
            `• Reminder lead time: ${s.reminder_lead_minutes} min\n` +
            `• Default task duration: ${s.default_task_duration_minutes} min\n` +
            `• Morning summary: ${s.morning_summary_enabled ? "On" : "Off"} at ${s.morning_summary_time}\n` +
            `• 11 PM planner: ${s.daily_planner_enabled ? "On" : "Off"} at ${s.daily_planner_time}\n` +
            `• Follow-ups: ${s.follow_up_enabled ? "On" : "Off"}\n` +
            `• Weekly report: ${s.weekly_report_enabled ? "On" : "Off"} at ${s.weekly_report_time}\n\n` +
            `Update examples:\n/settings lead 10\n/settings morning 07:30\n/settings planner 23:00\n/settings duration 45`
        );
        return true;
      }

      const [key, val] = argText.split(/\s+/);
      const k = (key || "").toLowerCase();
      if (k === "lead") {
        const updated = await updateUserSettings(env.DB, chatId, { reminder_lead_minutes: Number(val) });
        await replyAndSave(env, chatId, `Updated reminder lead time to ${updated.reminder_lead_minutes} minutes.`);
        return true;
      }
      if (k === "duration") {
        const updated = await updateUserSettings(env.DB, chatId, { default_task_duration_minutes: Number(val) });
        await replyAndSave(env, chatId, `Updated default task duration to ${updated.default_task_duration_minutes} minutes.`);
        return true;
      }
      if (k === "morning") {
        if (val === "off" || val === "on") {
          await updateUserSettings(env.DB, chatId, { morning_summary_enabled: val === "on" });
          await replyAndSave(env, chatId, `Morning summary turned ${val}.`);
          return true;
        }
        const hhmm = validateHHMM(val);
        if (!hhmm) {
          await replyAndSave(env, chatId, "Provide HH:MM (e.g. 07:30) or on/off.");
          return true;
        }
        await updateUserSettings(env.DB, chatId, { morning_summary_time: hhmm, morning_summary_enabled: true });
        await replyAndSave(env, chatId, `Morning summary set to ${hhmm} IST.`);
        return true;
      }
      if (k === "planner") {
        if (val === "off" || val === "on") {
          await updateUserSettings(env.DB, chatId, { daily_planner_enabled: val === "on" });
          await replyAndSave(env, chatId, `Daily planner turned ${val}.`);
          return true;
        }
        const hhmm = validateHHMM(val);
        if (!hhmm) {
          await replyAndSave(env, chatId, "Provide HH:MM (e.g. 23:00) or on/off.");
          return true;
        }
        await updateUserSettings(env.DB, chatId, { daily_planner_time: hhmm, daily_planner_enabled: true });
        await replyAndSave(env, chatId, `Daily planner set to ${hhmm} IST.`);
        return true;
      }
      await replyAndSave(env, chatId, "Unknown setting. Try /settings lead 10, /settings morning 07:00, /settings planner 23:00, or /settings duration 30.");
      return true;
    }

    case "/dashboard": {
      const issued = await issueDashboardLoginToken(env.DB, chatId);
      const origin = options.origin || "https://personal-ai-worker.svyokesh25.workers.dev";
      const url = `${origin}/dashboard/?token=${issued.token}`;
      await replyAndSave(
        env,
        chatId,
        `🔐 Your secure Web Dashboard login link (expires in 15 minutes, one-time use):\n\n${url}\n\nOr paste this one-time token on the login screen:\n${issued.token}`
      );
      return true;
    }

    default:
      return false;
  }
}
