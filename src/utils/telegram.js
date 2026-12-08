import { TELEGRAM_API, TELEGRAM_TIMEOUT_MS, VOICE_MAX_BYTES } from "../config.js";
import { logError, logWarn } from "./logging.js";

export function splitMessage(text, maxLength = 4000) {
  const chunks = [];
  let remaining = String(text ?? "");

  while (remaining.length > maxLength) {
    let splitAt = remaining.lastIndexOf("\n", maxLength);
    if (splitAt < maxLength / 2) {
      splitAt = remaining.lastIndexOf(" ", maxLength);
    }
    if (splitAt < maxLength / 2) {
      splitAt = maxLength;
    }
    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).trimStart();
  }

  if (remaining.length) chunks.push(remaining);
  return chunks.length ? chunks : [""];
}

export async function telegramRequest(env, method, body, retries = 1) {
  if (!env?.TELEGRAM_BOT_TOKEN) {
    return {
      ok: false,
      error_code: 500,
      description: "TELEGRAM_BOT_TOKEN is missing",
      permanent: true
    };
  }

  const url = `${TELEGRAM_API}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS)
      });

      const rawText = await response.text();
      let data = null;
      try {
        data = JSON.parse(rawText);
      } catch {
        data = {
          ok: false,
          error_code: response.status,
          description: `Non-JSON Telegram response (${response.status})`
        };
      }

      if (response.ok && data?.ok) {
        return data;
      }

      const code = Number(data?.error_code || response.status || 0);
      const isTransient = code === 429 || code >= 500;
      const permanent = code === 400 || code === 401 || code === 403 || code === 404;

      if (isTransient && attempt < retries) {
        const retryAfterMs = Math.min(
          Number(data?.parameters?.retry_after || 1) * 1000,
          3000
        );
        await new Promise((r) => setTimeout(r, retryAfterMs));
        continue;
      }

      logWarn("telegram.api_error", {
        method,
        error_code: code,
        description: data?.description || "Telegram API error"
      });

      return {
        ok: false,
        error_code: code,
        description: data?.description || `HTTP ${response.status}`,
        permanent
      };
    } catch (error) {
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      logError("telegram.network_error", error, { method });
      return {
        ok: false,
        error_code: 0,
        description: error?.message || "Network error",
        permanent: false
      };
    }
  }

  return {
    ok: false,
    error_code: 0,
    description: "Exhausted Telegram retries",
    permanent: false
  };
}

export async function sendTelegramMessageDetailed(
  env,
  chatId,
  text,
  options = {}
) {
  const chunks = splitMessage(String(text ?? ""), 4000);
  let lastMessageId = null;

  for (let i = 0; i < chunks.length; i += 1) {
    const payload = {
      chat_id: String(chatId),
      text: chunks[i]
    };

    if (options.parse_mode) {
      payload.parse_mode = options.parse_mode;
    }
    if (i === chunks.length - 1 && options.reply_markup) {
      payload.reply_markup = options.reply_markup;
    }

    const res = await telegramRequest(env, "sendMessage", payload, 1);
    if (!res.ok) {
      return {
        ok: false,
        messageId: lastMessageId,
        error: res.description || "Telegram send failed",
        errorCode: res.error_code || 0,
        permanent: Boolean(res.permanent)
      };
    }

    lastMessageId = res.result?.message_id ?? lastMessageId;
  }

  return {
    ok: true,
    messageId: lastMessageId,
    error: null,
    errorCode: 200,
    permanent: false
  };
}

export async function sendTelegramMessage(env, chatId, text, options = {}) {
  const res = await sendTelegramMessageDetailed(env, chatId, text, options);
  return res.ok;
}

export async function answerCallbackQuery(env, callbackQueryId, text = "") {
  if (!callbackQueryId) return false;
  const res = await telegramRequest(
    env,
    "answerCallbackQuery",
    {
      callback_query_id: callbackQueryId,
      text: String(text).slice(0, 180)
    },
    0
  );
  return Boolean(res.ok);
}

export async function getTelegramFile(env, fileId) {
  const res = await telegramRequest(env, "getFile", { file_id: fileId }, 1);
  if (!res.ok || !res.result?.file_path) {
    throw new Error(res.description || "Failed to retrieve Telegram file metadata");
  }
  const fileSize = Number(res.result.file_size || 0);
  if (fileSize > VOICE_MAX_BYTES) {
    throw new Error(
      `Audio file is too large (${Math.round(fileSize / (1024 * 1024))} MB). Max supported size is ${Math.round(VOICE_MAX_BYTES / (1024 * 1024))} MB.`
    );
  }
  return {
    filePath: res.result.file_path,
    fileSize
  };
}

export async function downloadTelegramFile(env, filePath) {
  if (!env?.TELEGRAM_BOT_TOKEN) {
    throw new Error("TELEGRAM_BOT_TOKEN is missing");
  }
  const cleanPath = String(filePath || "").replace(/^\/+/, "");
  if (!cleanPath || cleanPath.includes("..")) {
    throw new Error("Invalid Telegram file path");
  }

  const url = `${TELEGRAM_API}/file/bot${env.TELEGRAM_BOT_TOKEN}/${cleanPath}`;
  const response = await fetch(url, {
    method: "GET",
    signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS)
  });

  if (!response.ok) {
    throw new Error(`Telegram file download failed with status ${response.status}`);
  }

  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > VOICE_MAX_BYTES) {
    throw new Error("Downloaded audio exceeds maximum allowed size.");
  }
  return buffer;
}
