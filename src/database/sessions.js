import {
  DASHBOARD_LOGIN_TTL_MINUTES,
  DASHBOARD_SESSION_TTL_DAYS
} from "../config.js";
import { randomTokenHex, sha256Hex } from "../utils/crypto.js";
import { runExec, runQueryAll, runQueryFirst } from "./db.js";

export async function issueDashboardLoginToken(db, chatId) {
  const rawToken = randomTokenHex(24);
  const tokenHash = await sha256Hex(rawToken);
  const nowIso = new Date().toISOString();
  const expiresAt = new Date(
    Date.now() + DASHBOARD_LOGIN_TTL_MINUTES * 60 * 1000
  ).toISOString();

  await runExec(
    db,
    `INSERT INTO dashboard_login_tokens (chat_id, token_hash, expires_at, created_at)
     VALUES (?, ?, ?, ?)`,
    [String(chatId), tokenHash, expiresAt, nowIso]
  );

  return { token: rawToken, expiresAt };
}

export async function exchangeLoginTokenForSession(db, rawLoginToken) {
  const clean = String(rawLoginToken || "").trim();
  if (!clean) return null;

  const loginHash = await sha256Hex(clean);
  const nowIso = new Date().toISOString();

  // Atomic one-time claim
  const claimed = await runQueryAll(
    db,
    `UPDATE dashboard_login_tokens
     SET used_at = ?
     WHERE token_hash = ?
       AND used_at IS NULL
       AND expires_at > ?
     RETURNING id, chat_id`,
    [nowIso, loginHash, nowIso]
  );

  if (!claimed.length) return null;

  const chatId = String(claimed[0].chat_id);
  const sessionToken = randomTokenHex(32);
  const sessionHash = await sha256Hex(sessionToken);
  const expiresAt = new Date(
    Date.now() + DASHBOARD_SESSION_TTL_DAYS * 86400 * 1000
  ).toISOString();

  await runExec(
    db,
    `INSERT INTO dashboard_sessions (chat_id, token_hash, expires_at, last_used_at, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    [chatId, sessionHash, expiresAt, nowIso, nowIso]
  );

  return {
    sessionToken,
    chatId,
    expiresAt
  };
}

export async function revokeDashboardSession(db, sessionId, chatId) {
  const nowIso = new Date().toISOString();
  await runExec(
    db,
    `UPDATE dashboard_sessions
     SET revoked_at = ?
     WHERE id = ? AND chat_id = ?`,
    [nowIso, sessionId, String(chatId)]
  );
}

export async function cleanupExpiredDashboardTokens(db) {
  const nowIso = new Date().toISOString();
  await runExec(
    db,
    `DELETE FROM dashboard_login_tokens WHERE expires_at <= ?`,
    [nowIso]
  );
  await runExec(
    db,
    `DELETE FROM dashboard_sessions WHERE expires_at <= ? OR revoked_at IS NOT NULL`,
    [nowIso]
  );
}
