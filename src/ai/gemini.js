import {
  GEMINI_API,
  GEMINI_MAX_RETRIES,
  GEMINI_TIMEOUT_MS
} from "../config.js";
import { logError, logWarn } from "../utils/logging.js";

export class GeminiError extends Error {
  constructor(message, { code = "GEMINI_ERROR", status = 500, retryable = false } = {}) {
    super(message);
    this.name = "GeminiError";
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

export function parseGeminiJSON(text) {
  let cleaned = String(text ?? "").trim();
  cleaned = cleaned
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();

  // Attempt direct parse first; if model added leading/trailing prose, extract first JSON object
  try {
    const parsed = JSON.parse(cleaned);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new GeminiError("Gemini returned a non-object JSON payload.", {
        code: "INVALID_JSON",
        status: 502,
        retryable: true
      });
    }
    return parsed;
  } catch (err) {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        const sliced = JSON.parse(cleaned.slice(start, end + 1));
        if (sliced && typeof sliced === "object" && !Array.isArray(sliced)) {
          return sliced;
        }
      } catch {
        // fall through
      }
    }
    if (err instanceof GeminiError) throw err;
    throw new GeminiError("Could not parse Gemini JSON response.", {
      code: "INVALID_JSON",
      status: 502,
      retryable: true
    });
  }
}

export function getGeminiFriendlyErrorMessage(error) {
  if (error instanceof GeminiError) {
    switch (error.code) {
      case "MISSING_KEY":
        return "AI service is not configured right now. Slash commands like /tasks, /add, and /done still work.";
      case "RATE_LIMITED":
        return "I'm receiving too many AI requests right now (rate limit reached). Please wait a moment and try again, or use a quick command like /add or /tasks.";
      case "TIMEOUT":
        return "The AI service took too long to respond. Please try again in a few seconds.";
      case "INVALID_JSON":
      case "EMPTY_RESPONSE":
        return "I got an unclear response from the AI engine. Could you rephrase that?";
      default:
        return "The AI service is temporarily unavailable. Please try again shortly.";
    }
  }
  return "I encountered an error while processing your message. Please try again.";
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function callGeminiRaw(env, requestBody, options = {}) {
  if (!env?.GEMINI_API_KEY) {
    throw new GeminiError("GEMINI_API_KEY is missing.", {
      code: "MISSING_KEY",
      status: 500,
      retryable: false
    });
  }

  const maxRetries = options.maxRetries ?? GEMINI_MAX_RETRIES;
  const timeoutMs = options.timeoutMs ?? GEMINI_TIMEOUT_MS;
  const fetchFn = options.fetchFn || fetch;
  const url = `${GEMINI_API}?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;

  let lastError = null;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const response = await fetchFn(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody),
        signal: AbortSignal.timeout(timeoutMs)
      });

      const rawText = await response.text();
      let data = null;
      try {
        data = JSON.parse(rawText);
      } catch {
        data = null;
      }

      if (!response.ok) {
        const status = response.status;
        const apiMessage = data?.error?.message || `HTTP ${status}`;
        const isRateLimit = status === 429;
        const isTransient = isRateLimit || status >= 500;

        logWarn("gemini.http_error", {
          status,
          attempt,
          message: apiMessage
        });

        const err = new GeminiError(`Gemini API request failed: ${status}`, {
          code: isRateLimit ? "RATE_LIMITED" : "UPSTREAM_ERROR",
          status,
          retryable: isTransient
        });

        if (isTransient && attempt < maxRetries) {
          const retryAfterSec = Number(response.headers.get("Retry-After") || 0);
          const backoffMs = retryAfterSec > 0
            ? Math.min(retryAfterSec * 1000, 3000)
            : Math.min(600 * Math.pow(2, attempt), 2500);
          await sleep(backoffMs);
          lastError = err;
          continue;
        }
        throw err;
      }

      const text = data?.candidates?.[0]?.content?.parts
        ?.map((part) => part.text || "")
        .join("")
        .trim();

      if (!text) {
        logWarn("gemini.empty_response", {
          attempt,
          finishReason: data?.candidates?.[0]?.finishReason || null,
          promptFeedback: data?.promptFeedback || null
        });
        const err = new GeminiError("Gemini returned an empty response.", {
          code: "EMPTY_RESPONSE",
          status: 502,
          retryable: true
        });
        if (attempt < maxRetries) {
          await sleep(400);
          lastError = err;
          continue;
        }
        throw err;
      }

      return text;
    } catch (error) {
      if (error instanceof GeminiError) {
        lastError = error;
        if (!error.retryable || attempt >= maxRetries) {
          throw error;
        }
        continue;
      }

      const isTimeout =
        error?.name === "TimeoutError" ||
        error?.name === "AbortError" ||
        /timed? out/i.test(String(error?.message || ""));

      const wrapped = new GeminiError(
        isTimeout ? "Gemini request timed out" : (error?.message || "Gemini network error"),
        {
          code: isTimeout ? "TIMEOUT" : "UPSTREAM_ERROR",
          status: isTimeout ? 504 : 502,
          retryable: true
        }
      );

      logError("gemini.request_exception", wrapped, { attempt });
      lastError = wrapped;

      if (attempt < maxRetries) {
        await sleep(500 * (attempt + 1));
        continue;
      }
      throw wrapped;
    }
  }

  throw lastError || new GeminiError("Gemini request failed");
}

export async function callGeminiJSON(env, requestBody, options = {}) {
  const maxRetries = options.maxRetries ?? GEMINI_MAX_RETRIES;
  let lastError = null;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const text = await callGeminiRaw(env, requestBody, {
        ...options,
        maxRetries: attempt === 0 ? maxRetries : 0
      });
      return parseGeminiJSON(text);
    } catch (error) {
      lastError = error;
      if (
        error instanceof GeminiError &&
        error.code === "INVALID_JSON" &&
        attempt < 1
      ) {
        logWarn("gemini.retry_invalid_json", { attempt });
        continue;
      }
      throw error;
    }
  }

  throw lastError;
}

export async function transcribeAudioWithGemini(
  env,
  { audioBase64, mimeType },
  options = {}
) {
  const text = await callGeminiRaw(
    env,
    {
      contents: [
        {
          role: "user",
          parts: [
            {
              text: "Transcribe this audio message verbatim into plain text in the language spoken (English or transliterated/translated clearly if needed, preserving times, dates, and task names accurately). Return ONLY JSON: {\"transcript\": \"...\"}."
            },
            {
              inlineData: {
                mimeType,
                data: audioBase64
              }
            }
          ]
        }
      ],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: "application/json"
      }
    },
    options
  );

  const parsed = parseGeminiJSON(text);
  return String(parsed.transcript || "").trim();
}
