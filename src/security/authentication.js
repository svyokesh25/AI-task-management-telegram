import { sha256Hex, timingSafeEqual } from "../utils/crypto.js";
import { logWarn } from "../utils/logging.js";

/**
 * Verifies Telegram webhook secret token when TELEGRAM_WEBHOOK_SECRET is configured.
 * Supports either header X-Telegram-Bot-Api-Secret-Token or secret path suffix /telegram/<secret>.
 */
export function verifyTelegramWebhookRequest(request, env, pathSecret = null) {
  const configuredSecret = env?.TELEGRAM_WEBHOOK_SECRET;
  if (!configuredSecret) {
    // Secret not configured yet; allow structured Telegram updates while logging advisory.
    return { ok: true, enforced: false };
  }

  const headerToken = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  if (headerToken && timingSafeEqual(headerToken, configuredSecret)) {
    return { ok: true, enforced: true };
  }

  if (pathSecret && timingSafeEqual(pathSecret, configuredSecret)) {
    return { ok: true, enforced: true };
  }

  logWarn("security.webhook_auth_failed", {
    hasHeader: Boolean(headerToken),
    hasPathSecret: Boolean(pathSecret)
  });

  return { ok: false, enforced: true };
}

export function extractBearerToken(request) {
  const auth = request.headers.get("Authorization") || "";
  const match = auth.match(/^Bearer\s+(.+)$/i);
  if (match) return match[1].trim();

  const cookieHeader = request.headers.get("Cookie") || "";
  const cookies = cookieHeader.split(";").map((part) => part.trim());
  for (const cookie of cookies) {
    if (cookie.startsWith("pa_session=")) {
      return decodeURIComponent(cookie.slice("pa_session=".length));
    }
  }
  return null;
}

export async function authenticateDashboardRequest(request, env) {
  const token = extractBearerToken(request);
  if (!token) {
    return { ok: false, status: 401, error: "Authentication required" };
  }

  const tokenHash = await sha256Hex(token);
  const nowIso = new Date().toISOString();

  const session = await env.DB.prepare(
    `SELECT id, chat_id, expires_at
     FROM dashboard_sessions
     WHERE token_hash = ?
       AND revoked_at IS NULL
       AND expires_at > ?
     LIMIT 1`
  )
    .bind(tokenHash, nowIso)
    .first();

  if (!session) {
    return { ok: false, status: 401, error: "Invalid or expired session" };
  }

  await env.DB.prepare(
    `UPDATE dashboard_sessions
     SET last_used_at = ?
     WHERE id = ?`
  )
    .bind(nowIso, session.id)
    .run();

  return {
    ok: true,
    chatId: String(session.chat_id),
    sessionId: session.id,
    expiresAt: session.expires_at
  };
}
