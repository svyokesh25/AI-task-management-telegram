import { sanitizeText } from "../security/validation.js";
import { isValidDateString } from "../utils/timezone.js";
import { runExec, runQueryAll, runQueryFirst } from "./db.js";

export async function createGoal(db, { chatId, title, description = null, targetDate = null }) {
  const cleanTitle = sanitizeText(title, 200, false);
  if (!cleanTitle) throw new Error("Goal title is required.");
  const cleanDesc = description ? sanitizeText(description, 1000, true) : null;
  const cleanDate = targetDate && isValidDateString(targetDate) ? targetDate : null;
  const nowIso = new Date().toISOString();

  const res = await runExec(
    db,
    `INSERT INTO goals (chat_id, title, description, target_date, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'active', ?, ?)`,
    [String(chatId), cleanTitle, cleanDesc, cleanDate, nowIso, nowIso]
  );

  return await getGoalById(db, chatId, res.meta?.last_row_id);
}

export async function getGoalById(db, chatId, goalId) {
  return await runQueryFirst(
    db,
    `SELECT * FROM goals WHERE id = ? AND chat_id = ?`,
    [goalId, String(chatId)]
  );
}

export async function listGoals(db, chatId, status = "all") {
  if (status && status !== "all") {
    return await runQueryAll(
      db,
      `SELECT * FROM goals WHERE chat_id = ? AND status = ? ORDER BY id DESC`,
      [String(chatId), status]
    );
  }
  return await runQueryAll(
    db,
    `SELECT * FROM goals WHERE chat_id = ? ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, id DESC`,
    [String(chatId)]
  );
}

export async function updateGoal(db, chatId, goalId, updates) {
  const existing = await getGoalById(db, chatId, goalId);
  if (!existing) return null;
  const nowIso = new Date().toISOString();

  await runExec(
    db,
    `UPDATE goals
     SET title = ?,
         description = ?,
         target_date = ?,
         status = ?,
         updated_at = ?
     WHERE id = ? AND chat_id = ?`,
    [
      updates.title !== undefined ? sanitizeText(updates.title, 200, false) : existing.title,
      updates.description !== undefined
        ? (updates.description ? sanitizeText(updates.description, 1000, true) : null)
        : existing.description,
      updates.targetDate !== undefined
        ? (updates.targetDate && isValidDateString(updates.targetDate) ? updates.targetDate : null)
        : existing.target_date,
      updates.status !== undefined ? updates.status : existing.status,
      nowIso,
      goalId,
      String(chatId)
    ]
  );

  return await getGoalById(db, chatId, goalId);
}

export async function deleteGoal(db, chatId, goalId) {
  const res = await runExec(
    db,
    `DELETE FROM goals WHERE id = ? AND chat_id = ?`,
    [goalId, String(chatId)]
  );
  return (res.meta?.changes || 0) > 0;
}
