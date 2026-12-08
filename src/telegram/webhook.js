import { saveConversation } from "../database/conversations.js";
import { claimProcessedUpdate, clearConversationState } from "../database/state.js";
import { verifyTelegramWebhookRequest } from "../security/authentication.js";
import { isChatAuthorized } from "../security/authorization.js";
import {
  isValidTelegramUpdate,
  parsePositiveIntId,
  validateIncomingMessageText
} from "../security/validation.js";
import {
  completeTaskWithMessage,
  cancelTaskWithMessage,
  rescheduleTaskWithCheck
} from "../tasks/task-service.js";
import { getTaskById } from "../database/tasks.js";
import { logInfo, logWarn } from "../utils/logging.js";
import { answerCallbackQuery, sendTelegramMessageDetailed } from "../utils/telegram.js";
import { handleSlashCommand } from "./commands.js";
import { processNaturalLanguageMessage, replyAndSave } from "./messages.js";
import { handleTelegramVoiceMessage } from "./voice.js";

async function handleCallbackQuery(env, callbackQuery) {
  const chatId = String(callbackQuery.message?.chat?.id || "");
  const data = String(callbackQuery.data || "");
  if (!chatId || !data) return;

  if (data === "conflict:confirm") {
    await answerCallbackQuery(env, callbackQuery.id, "Confirmed");
    await processNaturalLanguageMessage(env, chatId, "yes", null);
    return;
  }

  if (data === "conflict:cancel") {
    await answerCallbackQuery(env, callbackQuery.id, "Cancelled");
    await processNaturalLanguageMessage(env, chatId, "no", null);
    return;
  }

  const parts = data.split(":");
  if (parts[0] === "task" && parts.length === 3) {
    const action = parts[1];
    const taskId = parsePositiveIntId(parts[2]);
    if (!taskId) {
      await answerCallbackQuery(env, callbackQuery.id, "Invalid task");
      return;
    }

    if (action === "done") {
      const msg = await completeTaskWithMessage(env.DB, chatId, { taskId });
      await clearConversationState(env.DB, chatId);
      await answerCallbackQuery(env, callbackQuery.id, "Marked completed");
      await replyAndSave(env, chatId, msg);
      return;
    }

    if (action === "cancel") {
      const msg = await cancelTaskWithMessage(env.DB, chatId, { taskId });
      await clearConversationState(env.DB, chatId);
      await answerCallbackQuery(env, callbackQuery.id, "Cancelled");
      await replyAndSave(env, chatId, msg);
      return;
    }

    if (action === "snooze30") {
      const newIso = new Date(Date.now() + 30 * 60 * 1000).toISOString();
      const res = await rescheduleTaskWithCheck(env.DB, chatId, { taskId }, newIso, {
        force: true
      });
      await answerCallbackQuery(env, callbackQuery.id, "Snoozed 30m");
      await replyAndSave(env, chatId, res.message);
      return;
    }

    if (action === "reschedule1d") {
      const task = await getTaskById(env.DB, chatId, taskId);
      const baseMs = task?.scheduled_at
        ? Math.max(new Date(task.scheduled_at).getTime(), Date.now())
        : Date.now();
      const newIso = new Date(baseMs + 24 * 3600 * 1000).toISOString();
      const res = await rescheduleTaskWithCheck(env.DB, chatId, { taskId }, newIso, {
        force: true
      });
      await clearConversationState(env.DB, chatId);
      await answerCallbackQuery(env, callbackQuery.id, "Moved +1 day");
      await replyAndSave(env, chatId, res.message);
      return;
    }
  }

  await answerCallbackQuery(env, callbackQuery.id);
}

export async function handleTelegramWebhook(request, env, ctx, pathSecret = null) {
  const auth = verifyTelegramWebhookRequest(request, env, pathSecret);
  if (!auth.ok) {
    return new Response("Unauthorized", { status: 401 });
  }

  let update;
  try {
    update = await request.json();
  } catch {
    return new Response("Bad Request: Invalid JSON", { status: 400 });
  }

  if (!isValidTelegramUpdate(update)) {
    logWarn("webhook.invalid_update", { updateId: update?.update_id ?? null });
    return new Response("Bad Request: Invalid Telegram update", { status: 400 });
  }

  const msgObj = update.message || update.edited_message || update.callback_query?.message;
  const chatId = msgObj?.chat?.id !== undefined ? String(msgObj.chat.id) : "";

  if (!isChatAuthorized(chatId, env)) {
    // Return 200 OK to avoid Telegram retrying unauthorized chats indefinitely
    return new Response("OK");
  }

  const claimed = await claimProcessedUpdate(env.DB, update.update_id, chatId);
  if (!claimed) {
    logInfo("webhook.duplicate_update_ignored", {
      updateId: update.update_id,
      chatId
    });
    return new Response("OK");
  }

  const origin = new URL(request.url).origin;

  logInfo("webhook.received", {
    updateId: update.update_id,
    chatId,
    type: update.callback_query
      ? "callback_query"
      : msgObj?.voice || msgObj?.audio
        ? "voice"
        : "text"
  });

  if (update.callback_query) {
    await handleCallbackQuery(env, update.callback_query);
    return new Response("OK");
  }

  const message = update.message || update.edited_message;
  if (!message) {
    return new Response("OK");
  }

  if (message.voice || message.audio) {
    await handleTelegramVoiceMessage(env, message, ctx, { origin });
    return new Response("OK");
  }

  if (typeof message.text === "string") {
    const check = validateIncomingMessageText(message.text);
    if (!check.ok) {
      if (check.reason === "too_long") {
        await sendTelegramMessageDetailed(
          env,
          chatId,
          "Your message is too long (max 10,000 characters). Please shorten it."
        );
      }
      return new Response("OK");
    }

    const userText = check.text;
    await saveConversation(env.DB, chatId, "user", userText);

    if (userText.startsWith("/")) {
      const handled = await handleSlashCommand(env, chatId, userText, ctx, { origin });
      if (handled) return new Response("OK");
    }

    await processNaturalLanguageMessage(env, chatId, userText, ctx);
  }

  return new Response("OK");
}
