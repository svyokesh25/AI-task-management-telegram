export const TELEGRAM_API = "https://api.telegram.org";
export const GEMINI_MODEL = "gemini-2.5-flash";
export const GEMINI_API = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

export const TIME_ZONE = "Asia/Kolkata";
export const IST_OFFSET_MINUTES = 330;

export const HISTORY_LIMIT = 14;
export const CONVERSATION_RETENTION_PER_CHAT = 200;
export const MEMORY_LIMIT_CHARS = 6000;
export const MAX_MEMORIES_PER_USER = 100;
export const MAX_USER_MESSAGE_LENGTH = 10000;

export const DEFAULT_TASK_DURATION_MINUTES = 30;
export const DEFAULT_REMINDER_LEAD_MINUTES = 10;
export const MAX_NOTIFICATION_ATTEMPTS = 5;

export const GEMINI_TIMEOUT_MS = 25000;
export const GEMINI_MAX_RETRIES = 2;
export const TELEGRAM_TIMEOUT_MS = 20000;

export const VOICE_MAX_BYTES = 20 * 1024 * 1024;
export const SUPPORTED_AUDIO_MIMES = new Set([
  "audio/ogg",
  "audio/mpeg",
  "audio/mp3",
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/wav",
  "audio/x-wav",
  "audio/aac",
  "audio/x-aac",
  "audio/flac",
  "audio/webm",
  "audio/pcm"
]);

export const DASHBOARD_LOGIN_TTL_MINUTES = 15;
export const DASHBOARD_SESSION_TTL_DAYS = 7;
export const PENDING_STATE_TTL_MINUTES = 30;
