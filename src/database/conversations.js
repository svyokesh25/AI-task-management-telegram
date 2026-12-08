import {
  CONVERSATION_RETENTION_PER_CHAT,
  HISTORY_LIMIT,
  MAX_USER_MESSAGE_LENGTH
} from "../config.js";
import { runExec, runQueryAll } from "./db.js";

export async function saveConversation(db, chatId, role, message) {
  const cleanRole = role === "assistant" ? "assistant" : "user";
  const cleanMsg = String(message ?? "").slice(0, MAX_USER_MESSAGE_LENGTH);
  if (!cleanMsg) return;

  await runExec(
    db,
    `INSERT INTO conversations (chat_id, role, message)
     VALUES (?, ?, ?)`,
    [String(chatId), cleanRole, cleanMsg]
  );

  // Enforce retention policy per chat to keep history bounded
  await runExec(
    db,
    `DELETE FROM conversations
     WHERE chat_id = ?
       AND id NOT IN (
         SELECT id FROM conversations
         WHERE chat_id = ?
         ORDER BY id DESC
         LIMIT ?
       )`,
    [String(chatId), String(chatId), CONVERSATION_RETENTION_PER_CHAT]
  );
}

/**
 * Returns conversation history formatted for Gemini generateContent (`user` / `model`),
 * ensuring consecutive turns of the same role are merged and leading `model` turns are trimmed.
 */
export async function getConversationHistory(db, chatId, limit = HISTORY_LIMIT) {
  const rows = await runQueryAll(
    db,
    `SELECT role, message
     FROM conversations
     WHERE chat_id = ?
     ORDER BY id DESC
     LIMIT ?`,
    [String(chatId), limit]
  );

  const ordered = rows.reverse().map((item) => ({
    role: item.role === "assistant" ? "model" : "user",
    text: String(item.message || "")
  }));

  // Drop leading model turns so Gemini always starts with a user turn
  while (ordered.length && ordered[0].role === "model") {
    ordered.shift();
  }

  // Merge consecutive same-role messages (can happen if a previous turn errored)
  const normalized = [];
  for (const item of ordered) {
    if (!item.text) continue;
    const prev = normalized[normalized.length - 1];
    if (prev && prev.role === item.role) {
      prev.parts[0].text += `\n${item.text}`;
    } else {
      normalized.push({
        role: item.role,
        parts: [{ text: item.text }]
      });
    }
  }

  return normalized;
}

export async function getActiveChatIds(db) {
  const rows = await runQueryAll(
    db,
    `SELECT DISTINCT chat_id FROM (
       SELECT chat_id FROM conversations
       UNION
       SELECT chat_id FROM tasks
       UNION
       SELECT chat_id FROM user_settings
       UNION
       SELECT chat_id FROM recurring_tasks WHERE active = 1
     )`
  );
  return rows.map((r) => String(r.chat_id));
}
