import { logWarn } from "../utils/logging.js";

export function parseAllowedChatIds(env) {
  const raw = String(env?.ALLOWED_CHAT_IDS || "").trim();
  if (!raw) return null;
  const set = new Set(
    raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );
  return set.size ? set : null;
}

export function isValidChatId(chatId) {
  return typeof chatId === "string" && /^-?\d{3,24}$/.test(chatId.trim());
}

export function isChatAuthorized(chatId, env) {
  const id = String(chatId ?? "").trim();
  if (!isValidChatId(id)) {
    logWarn("security.invalid_chat_id", { chatId: id });
    return false;
  }

  const allowlist = parseAllowedChatIds(env);
  if (allowlist && !allowlist.has(id)) {
    logWarn("security.unauthorized_chat", { chatId: id });
    return false;
  }

  return true;
}

export function assertResourceOwner(row, chatId) {
  return Boolean(row && String(row.chat_id) === String(chatId));
}
