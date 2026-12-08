import { getGeminiFriendlyErrorMessage } from "../ai/gemini.js";
import { extractAndSaveMemories } from "../ai/memory.js";
import { understandMessage } from "../ai/understanding.js";
import { getConversationHistory, saveConversation } from "../database/conversations.js";
import { createGoal, listGoals } from "../database/goals.js";
import {
  deleteMemory,
  getUserMemoriesPromptText,
  listMemories,
  saveMemory
} from "../database/memories.js";
import { listRecurringTasks } from "../database/recurring.js";
import { clearConversationState, getConversationState } from "../database/state.js";
import { listTasks } from "../database/tasks.js";
import { getProductivitySummaryText } from "../planner/weekly-report.js";
import { containsSensitiveData } from "../security/validation.js";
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
import { logError, logInfo } from "../utils/logging.js";
import { sendTelegramMessageDetailed } from "../utils/telegram.js";
import { formatIST } from "../utils/timezone.js";

export async function replyAndSave(env, chatId, text, options = {}) {
  const res = await sendTelegramMessageDetailed(env, chatId, text, options);
  if (res.ok) {
    await saveConversation(env.DB, chatId, "assistant", text);
  }
  return res.ok;
}

export async function formatMemoriesList(db, chatId) {
  const rows = await listMemories(db, chatId);
  if (!rows.length) {
    return "I haven't saved any memories yet.";
  }
  const output = rows.map((item) => `• ${item.memory_key}: ${item.memory_value}`).join("\n");
  return `🧠 Your saved memories:\n\n${output}\n\nUse /forget <key> to delete one or /forget to delete all.`;
}

async function handlePendingConfirmation(env, chatId, state, userMessage) {
  const lower = userMessage.trim().toLowerCase();
  const isYes = /^(yes|yeah|yep|yup|ok|okay|confirm|keep both|do it|sure|proceed)\b/.test(lower);
  const isNo = /^(no|nope|nah|cancel|skip|stop|nevermind|never mind)\b/.test(lower);

  if (state.stateType === "conflict_confirm") {
    if (isYes) {
      const res = await createMultipleTasksFromDrafts(
        env.DB,
        chatId,
        state.payload?.drafts || [],
        { forceCreate: true }
      );
      await clearConversationState(env.DB, chatId);
      return { handled: true, reply: res.message };
    }
    if (isNo) {
      await clearConversationState(env.DB, chatId);
      return { handled: true, reply: "Cancelled scheduling the conflicting task(s)." };
    }
  }

  if (state.stateType === "reschedule_confirm") {
    if (isYes) {
      const p = state.payload || {};
      const res = await rescheduleTaskWithCheck(
        env.DB,
        chatId,
        { taskId: p.taskId },
        p.scheduledAt,
        { force: true }
      );
      await clearConversationState(env.DB, chatId);
      return { handled: true, reply: res.message };
    }
    if (isNo) {
      await clearConversationState(env.DB, chatId);
      return { handled: true, reply: "Reschedule cancelled." };
    }
  }

  if (state.stateType === "task_follow_up") {
    const taskId = state.payload?.taskId;
    if (taskId && isYes) {
      const msg = await completeTaskWithMessage(env.DB, chatId, { taskId });
      await clearConversationState(env.DB, chatId);
      return { handled: true, reply: msg };
    }
    if (taskId && isNo) {
      await clearConversationState(env.DB, chatId);
      return {
        handled: true,
        reply: `Okay, task #${taskId} remains pending. Tell me a new time if you'd like to reschedule it, or use /cancel ${taskId}.`
      };
    }
  }

  return { handled: false };
}

function summarizeStateForPrompt(state) {
  if (!state) return null;
  if (state.stateType === "conflict_confirm") {
    return `Waiting user confirmation to keep or cancel conflicting tasks: ${JSON.stringify(state.payload?.drafts || [])}`;
  }
  if (state.stateType === "reschedule_confirm") {
    return `Waiting user confirmation to reschedule task #${state.payload?.taskId} despite conflict.`;
  }
  if (state.stateType === "task_follow_up") {
    return `Recently asked user if task #${state.payload?.taskId} ("${state.payload?.title}") was completed.`;
  }
  if (state.stateType === "daily_planner_reply") {
    return `Recently sent the 11 PM tomorrow-planning prompt for ${state.payload?.promptDate}. User may reply with multiple tasks for tomorrow.`;
  }
  return null;
}

export async function processNaturalLanguageMessage(
  env,
  chatId,
  userMessage,
  ctx,
  options = {}
) {
  const prefix = options.replyPrefix ? `${options.replyPrefix}\n\n` : "";

  try {
    const activeState = await getConversationState(env.DB, chatId);

    if (activeState) {
      const quick = await handlePendingConfirmation(env, chatId, activeState, userMessage);
      if (quick.handled) {
        await replyAndSave(env, chatId, `${prefix}${quick.reply}`);
        return;
      }
    }

    const [history, memories, pendingTasks, activeRecurring] = await Promise.all([
      getConversationHistory(env.DB, chatId),
      getUserMemoriesPromptText(env.DB, chatId),
      listTasks(env.DB, chatId, { status: "pending", limit: 20 }),
      listRecurringTasks(env.DB, chatId, true)
    ]);

    const pendingTasksSummary = pendingTasks
      .map((t) => `#${t.id}: ${t.title}${t.scheduled_at ? ` @ ${formatIST(t.scheduled_at)}` : ""}`)
      .join("\n");

    const activeRecurringSummary = activeRecurring
      .map((r) => formatRecurringDescription(r))
      .join("\n");

    const result = await understandMessage(env, {
      history,
      memories,
      pendingTasksSummary,
      activeRecurringSummary,
      activeStateSummary: summarizeStateForPrompt(activeState)
    });

    logInfo("ai.action_resolved", { chatId, action: result.action });

    switch (result.action) {
      case "create_tasks": {
        if (!result.tasks?.length) {
          await replyAndSave(
            env,
            chatId,
            `${prefix}I understood you want to add a task, but couldn't identify its title.`
          );
          return;
        }
        const createdRes = await createMultipleTasksFromDrafts(
          env.DB,
          chatId,
          result.tasks
        );
        await replyAndSave(env, chatId, `${prefix}${createdRes.message}`, {
          reply_markup: createdRes.replyMarkup
        });
        return;
      }

      case "list_tasks": {
        const msg = await formatTaskListMessage(
          env.DB,
          chatId,
          result.filter || "pending",
          result.search || null
        );
        await replyAndSave(env, chatId, `${prefix}${msg}`);
        return;
      }

      case "complete_task": {
        const msg = await completeTaskWithMessage(env.DB, chatId, {
          taskId: result.taskId,
          taskQuery: result.taskQuery
        });
        await clearConversationState(env.DB, chatId);
        await replyAndSave(env, chatId, `${prefix}${msg}`);
        return;
      }

      case "edit_task": {
        const msg = await editTaskWithMessage(
          env.DB,
          chatId,
          { taskId: result.taskId, taskQuery: result.taskQuery },
          {
            title: result.title || undefined,
            scheduledAt: result.scheduledAt || undefined,
            durationMinutes: result.durationMinutes,
            category: result.category
          }
        );
        await replyAndSave(env, chatId, `${prefix}${msg}`);
        return;
      }

      case "reschedule_task": {
        const target =
          !result.taskId && !result.taskQuery && activeState?.stateType === "task_follow_up"
            ? { taskId: activeState.payload?.taskId }
            : { taskId: result.taskId, taskQuery: result.taskQuery };

        const res = await rescheduleTaskWithCheck(
          env.DB,
          chatId,
          target,
          result.scheduledAt
        );
        if (!res.replyMarkup) {
          await clearConversationState(env.DB, chatId);
        }
        await replyAndSave(env, chatId, `${prefix}${res.message}`, {
          reply_markup: res.replyMarkup
        });
        return;
      }

      case "delete_task": {
        const msg = await deleteTaskWithMessage(env.DB, chatId, {
          taskId: result.taskId,
          taskQuery: result.taskQuery
        });
        await replyAndSave(env, chatId, `${prefix}${msg}`);
        return;
      }

      case "cancel_task": {
        const msg = await cancelTaskWithMessage(env.DB, chatId, {
          taskId: result.taskId,
          taskQuery: result.taskQuery
        });
        await clearConversationState(env.DB, chatId);
        await replyAndSave(env, chatId, `${prefix}${msg}`);
        return;
      }

      case "create_recurring": {
        if (!result.recurring) {
          await replyAndSave(
            env,
            chatId,
            `${prefix}I understood you want a recurring reminder, please include the frequency and time (e.g. "Every day at 7 PM gym").`
          );
          return;
        }
        const created = await createRecurringSchedule(env.DB, {
          chatId,
          ...result.recurring
        });
        await replyAndSave(
          env,
          chatId,
          `${prefix}🔁 Recurring task created:\n${formatRecurringDescription(created)}`
        );
        return;
      }

      case "cancel_recurring": {
        const res = await stopRecurringByIdOrQuery(env.DB, chatId, {
          recurringId: result.recurringId,
          taskQuery: result.taskQuery
        });
        if (!res.found && res.ambiguous) {
          const opts = res.ambiguous
            .map((r) => formatRecurringDescription(r))
            .join("\n");
          await replyAndSave(
            env,
            chatId,
            `${prefix}Multiple recurring tasks matched. Use /repeat stop <id>:\n\n${opts}`
          );
          return;
        }
        await replyAndSave(
          env,
          chatId,
          res.found
            ? `${prefix}🛑 Stopped recurring task #${res.recurring.id}: ${res.recurring.title}`
            : `${prefix}I couldn't find an active recurring task matching that.`
        );
        return;
      }

      case "remember": {
        if (!result.memoryKey || !result.memoryValue) {
          await replyAndSave(
            env,
            chatId,
            `${prefix}I understood you want me to remember something, but couldn't extract the key and value clearly.`
          );
          return;
        }
        if (containsSensitiveData(result.memoryKey, result.memoryValue)) {
          await replyAndSave(
            env,
            chatId,
            `${prefix}For your security, I don't store passwords, API keys, tokens, or sensitive secrets.`
          );
          return;
        }
        const saved = await saveMemory(
          env.DB,
          chatId,
          result.memoryKey,
          result.memoryValue
        );
        await replyAndSave(
          env,
          chatId,
          `${prefix}🧠 Saved to memory:\n${saved.key}: ${saved.value}`
        );
        return;
      }

      case "forget_memory": {
        if (!result.memoryKey) {
          await replyAndSave(
            env,
            chatId,
            `${prefix}Which memory should I forget? Use /memory to view keys.`
          );
          return;
        }
        const deleted = await deleteMemory(env.DB, chatId, result.memoryKey);
        await replyAndSave(
          env,
          chatId,
          deleted
            ? `${prefix}Memory "${result.memoryKey}" deleted.`
            : `${prefix}I couldn't find a saved memory named "${result.memoryKey}".`
        );
        return;
      }

      case "list_memories": {
        const msg = await formatMemoriesList(env.DB, chatId);
        await replyAndSave(env, chatId, `${prefix}${msg}`);
        return;
      }

      case "create_goal": {
        if (!result.goal?.title) {
          await replyAndSave(
            env,
            chatId,
            `${prefix}Please share the goal title you'd like to save.`
          );
          return;
        }
        const goal = await createGoal(env.DB, {
          chatId,
          title: result.goal.title,
          description: result.goal.description,
          targetDate: result.goal.targetDate
        });
        await replyAndSave(
          env,
          chatId,
          `${prefix}🎯 Goal saved (#${goal.id}): ${goal.title}${goal.target_date ? ` (target: ${goal.target_date})` : ""}`
        );
        return;
      }

      case "list_goals": {
        const goals = await listGoals(env.DB, chatId, "active");
        const msg = goals.length
          ? "🎯 Your active goals:\n\n" +
            goals
              .map(
                (g) =>
                  `• #${g.id} ${g.title}${g.target_date ? ` (target: ${g.target_date})` : ""}`
              )
              .join("\n")
          : "You have no active goals yet. Use /goal add <title> to add one.";
        await replyAndSave(env, chatId, `${prefix}${msg}`);
        return;
      }

      case "analytics": {
        const report = await getProductivitySummaryText(
          env.DB,
          chatId,
          result.period || "weekly"
        );
        await replyAndSave(env, chatId, `${prefix}${report}`);
        return;
      }

      case "confirm_pending":
      case "cancel_pending": {
        if (activeState) {
          const quick = await handlePendingConfirmation(
            env,
            chatId,
            activeState,
            result.action === "confirm_pending" ? "yes" : "no"
          );
          if (quick.handled) {
            await replyAndSave(env, chatId, `${prefix}${quick.reply}`);
            return;
          }
        }
        await replyAndSave(
          env,
          chatId,
          `${prefix}${result.response || "There's nothing pending to confirm right now."}`
        );
        return;
      }

      default: {
        const answer = result.response || "I couldn't generate a response.";
        await replyAndSave(env, chatId, `${prefix}${answer}`);
        if (ctx?.waitUntil) {
          ctx.waitUntil(extractAndSaveMemories(env, chatId, userMessage));
        }
      }
    }
  } catch (error) {
    logError("message.ai_processing_failed", error, { chatId });
    const friendly = getGeminiFriendlyErrorMessage(error);
    await sendTelegramMessageDetailed(env, chatId, `${prefix}${friendly}`);
  }
}
