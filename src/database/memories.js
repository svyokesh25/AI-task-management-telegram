import { MAX_MEMORIES_PER_USER, MEMORY_LIMIT_CHARS } from "../config.js";
import {
  containsSensitiveData,
  normalizeMemoryKey,
  sanitizeText
} from "../security/validation.js";
import { runExec, runQueryAll } from "./db.js";

export async function saveMemory(db, chatId, key, value) {
  const safeKey = normalizeMemoryKey(key);
  const safeValue = sanitizeText(value, 1000, false);

  if (!safeKey || !safeValue) {
    throw new Error("Invalid memory key or value.");
  }

  if (containsSensitiveData(safeKey, safeValue)) {
    throw new Error(
      "Refusing to store sensitive credentials, passwords, or secrets in memory."
    );
  }

  const nowIso = new Date().toISOString();

  await runExec(
    db,
    `INSERT INTO user_memory (chat_id, memory_key, memory_value, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(chat_id, memory_key)
     DO UPDATE SET
       memory_value = excluded.memory_value,
       updated_at = excluded.updated_at`,
    [String(chatId), safeKey, safeValue, nowIso, nowIso]
  );

  // Enforce per-user memory cap by pruning oldest memories beyond limit
  await runExec(
    db,
    `DELETE FROM user_memory
     WHERE chat_id = ?
       AND id NOT IN (
         SELECT id FROM user_memory
         WHERE chat_id = ?
         ORDER BY updated_at DESC, id DESC
         LIMIT ?
       )`,
    [String(chatId), String(chatId), MAX_MEMORIES_PER_USER]
  );

  return { key: safeKey, value: safeValue };
}

export async function deleteMemory(db, chatId, key) {
  const safeKey = normalizeMemoryKey(key);
  if (!safeKey) return false;
  const res = await runExec(
    db,
    `DELETE FROM user_memory WHERE chat_id = ? AND memory_key = ?`,
    [String(chatId), safeKey]
  );
  return (res.meta?.changes || 0) > 0;
}

export async function deleteAllMemories(db, chatId) {
  const res = await runExec(
    db,
    `DELETE FROM user_memory WHERE chat_id = ?`,
    [String(chatId)]
  );
  return res.meta?.changes || 0;
}

export async function listMemories(db, chatId) {
  return await runQueryAll(
    db,
    `SELECT id, memory_key, memory_value, created_at, updated_at
     FROM user_memory
     WHERE chat_id = ?
     ORDER BY updated_at DESC, id DESC
     LIMIT ?`,
    [String(chatId), MAX_MEMORIES_PER_USER]
  );
}

export async function getUserMemoriesPromptText(db, chatId) {
  const rows = await listMemories(db, chatId);
  return rows
    .map((item) => `${item.memory_key}: ${item.memory_value}`)
    .join("\n")
    .slice(0, MEMORY_LIMIT_CHARS);
}
