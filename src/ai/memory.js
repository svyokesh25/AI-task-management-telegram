import { getUserMemoriesPromptText, saveMemory } from "../database/memories.js";
import { containsSensitiveData, normalizeMemoryKey } from "../security/validation.js";
import { logError, logInfo } from "../utils/logging.js";
import { callGeminiJSON } from "./gemini.js";
import { buildMemoryExtractionPrompt } from "./prompts.js";

export async function extractAndSaveMemories(env, chatId, userMessage) {
  try {
    if (!userMessage || userMessage.startsWith("/")) return 0;

    const existingMemories = await getUserMemoriesPromptText(env.DB, chatId);
    const prompt = buildMemoryExtractionPrompt(existingMemories, userMessage);

    const parsed = await callGeminiJSON(
      env,
      {
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: "application/json"
        }
      },
      { maxRetries: 1 }
    );

    if (!Array.isArray(parsed.memories)) return 0;

    let savedCount = 0;
    for (const item of parsed.memories.slice(0, 10)) {
      const key = normalizeMemoryKey(item?.key);
      const value = String(item?.value || "").trim();
      if (!key || !value || value.length > 1000) continue;
      if (containsSensitiveData(key, value)) {
        logInfo("memory.sensitive_skipped", { chatId, key });
        continue;
      }

      await saveMemory(env.DB, chatId, key, value);
      savedCount += 1;
    }

    if (savedCount > 0) {
      logInfo("memory.auto_saved", { chatId, count: savedCount });
    }
    return savedCount;
  } catch (error) {
    logError("memory.extraction_failed", error, { chatId });
    return 0;
  }
}
