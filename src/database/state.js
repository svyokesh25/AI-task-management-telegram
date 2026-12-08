import { PENDING_STATE_TTL_MINUTES } from "../config.js";
import { runExec, runQueryFirst } from "./db.js";

/**
 * Atomically records a Telegram update_id to prevent duplicate webhook processing.
 * Returns true if this update is new and claimed, false if already processed.
 */
export async function claimProcessedUpdate(db, updateId, chatId) {
  const res = await runExec(
    db,
    `INSERT OR IGNORE INTO processed_updates (update_id, chat_id, processed_at)
     VALUES (?, ?, ?)`,
    [updateId, String(chatId), new Date().toISOString()]
  );
  return (res.meta?.changes || 0) > 0;
}

export async function cleanupOldProcessedUpdates(db, keepDays = 14) {
  const cutoff = new Date(Date.now() - keepDays * 86400 * 1000).toISOString();
  await runExec(
    db,
    `DELETE FROM processed_updates WHERE processed_at < ?`,
    [cutoff]
  );
}

export async function getConversationState(db, chatId) {
  const row = await runQueryFirst(
    db,
    `SELECT chat_id, state_type, payload, expires_at
     FROM conversation_state
     WHERE chat_id = ?`,
    [String(chatId)]
  );
  if (!row) return null;

  if (row.expires_at && row.expires_at <= new Date().toISOString()) {
    await clearConversationState(db, chatId);
    return null;
  }

  try {
    return {
      chatId: row.chat_id,
      stateType: row.state_type,
      payload: JSON.parse(row.payload),
      expiresAt: row.expires_at
    };
  } catch {
    await clearConversationState(db, chatId);
    return null;
  }
}

export async function setConversationState(
  db,
  chatId,
  stateType,
  payload,
  ttlMinutes = PENDING_STATE_TTL_MINUTES
) {
  const nowIso = new Date().toISOString();
  const expiresAt = new Date(Date.now() + ttlMinutes * 60 * 1000).toISOString();
  const serialized = JSON.stringify(payload);

  await runExec(
    db,
    `INSERT INTO conversation_state (chat_id, state_type, payload, expires_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(chat_id)
     DO UPDATE SET
       state_type = excluded.state_type,
       payload = excluded.payload,
       expires_at = excluded.expires_at,
       updated_at = excluded.updated_at`,
    [String(chatId), stateType, serialized, expiresAt, nowIso, nowIso]
  );
}

export async function clearConversationState(db, chatId) {
  await runExec(
    db,
    `DELETE FROM conversation_state WHERE chat_id = ?`,
    [String(chatId)]
  );
}
