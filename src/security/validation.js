import {
  DEFAULT_TASK_DURATION_MINUTES,
  MAX_USER_MESSAGE_LENGTH
} from "../config.js";
import {
  addDaysToDateString,
  getISTDateString,
  istDateTimeToUTCISO,
  parseHHMMToMinutes,
  parseScheduledAtToUTCISO
} from "../utils/timezone.js";

const SENSITIVE_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\bsk-[A-Za-z0-9]{20,}\b/,
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\b\d{6,}:[A-Za-z0-9_-]{25,}\b/,
  /\b(password|passcode|pin|otp|secret_key|api_key|access_token|private_key|cvv|ssn)\s*[:=is]+\s*\S+/i,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/
];

export function sanitizeText(value, maxLength = 500, allowNewlines = false) {
  let text = String(value ?? "").replace(/\u0000/g, "");
  if (allowNewlines) {
    text = text.replace(/[\x01-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "");
  } else {
    text = text.replace(/[\x00-\x1F\x7F]/g, " ");
  }
  return text.trim().slice(0, maxLength);
}

export function validateIncomingMessageText(text) {
  const cleaned = sanitizeText(text, MAX_USER_MESSAGE_LENGTH + 1, true);
  if (!cleaned) {
    return { ok: false, reason: "empty", text: "" };
  }
  if (cleaned.length > MAX_USER_MESSAGE_LENGTH) {
    return {
      ok: false,
      reason: "too_long",
      text: cleaned.slice(0, MAX_USER_MESSAGE_LENGTH)
    };
  }
  return { ok: true, reason: null, text: cleaned };
}

export function normalizeMemoryKey(value) {
  const key = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");

  if (!key || key.length > 100) return null;
  return key;
}

export function containsSensitiveData(key, value) {
  const combined = `${key || ""} ${value || ""}`;
  if (/password|passcode|pin_code|otp|api_key|secret|token|cvv|credit_card/i.test(String(key || ""))) {
    return true;
  }
  return SENSITIVE_PATTERNS.some((pattern) => pattern.test(combined));
}

export function parsePositiveIntId(raw) {
  const cleaned = String(raw ?? "").trim().replace(/^#/, "");
  const num = Number(cleaned);
  if (!Number.isInteger(num) || num <= 0) return null;
  return num;
}

export function validateDurationMinutes(
  value,
  fallback = DEFAULT_TASK_DURATION_MINUTES
) {
  if (value === null || value === undefined || value === "") return fallback;
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  const rounded = Math.round(num);
  if (rounded < 5) return 5;
  if (rounded > 720) return 720;
  return rounded;
}

export function validateHHMM(value) {
  const mins = parseHHMMToMinutes(value);
  if (mins === null) return null;
  const h = String(Math.floor(mins / 60)).padStart(2, "0");
  const m = String(mins % 60).padStart(2, "0");
  return `${h}:${m}`;
}

/**
 * Parses common human date/time inputs used in slash commands like:
 * - "2026-12-09 21:00"
 * - "2026-12-09T21:00:00+05:30"
 * - "today 8pm" / "tomorrow 7:30 am" / "9:30 pm"
 */
export function parseFlexibleDateTimeInput(input, now = new Date()) {
  if (!input || typeof input !== "string") return null;
  const trimmed = input.trim();

  // Direct ISO or YYYY-MM-DD HH:MM
  const direct = parseScheduledAtToUTCISO(trimmed);
  if (direct) return direct;

  const lower = trimmed.toLowerCase();
  const todayStr = getISTDateString(now);

  let targetDate = null;
  let rest = lower;

  if (/\btomorrow\b/.test(lower)) {
    targetDate = addDaysToDateString(todayStr, 1);
    rest = lower.replace(/\btomorrow\b/, "").trim();
  } else if (/\btoday\b/.test(lower)) {
    targetDate = todayStr;
    rest = lower.replace(/\btoday\b/, "").trim();
  } else {
    const dateMatch = lower.match(/\b(\d{4}-\d{2}-\d{2})\b/);
    if (dateMatch) {
      targetDate = dateMatch[1];
      rest = lower.replace(dateMatch[1], "").trim();
    }
  }

  const timeMatch = rest.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i);
  if (!timeMatch) return null;

  let hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2] ?? "0");
  const meridiem = timeMatch[3]?.toLowerCase();

  if (minute > 59 || hour > 23) return null;
  if (meridiem === "pm" && hour < 12) hour += 12;
  if (meridiem === "am" && hour === 12) hour = 0;
  if (hour > 23) return null;

  const timeStr = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00`;

  if (!targetDate) {
    targetDate = todayStr;
    const candidateUTC = istDateTimeToUTCISO(targetDate, timeStr);
    if (candidateUTC && new Date(candidateUTC).getTime() <= now.getTime()) {
      targetDate = addDaysToDateString(todayStr, 1);
    }
  }

  return istDateTimeToUTCISO(targetDate, timeStr);
}

export function isValidTelegramUpdate(update) {
  if (!update || typeof update !== "object" || Array.isArray(update)) {
    return false;
  }
  if (!Number.isInteger(update.update_id) || update.update_id <= 0) {
    return false;
  }
  return Boolean(update.message || update.edited_message || update.callback_query);
}
