import { transcribeAudioWithGemini } from "../ai/gemini.js";
import { SUPPORTED_AUDIO_MIMES, VOICE_MAX_BYTES } from "../config.js";
import { saveConversation } from "../database/conversations.js";
import { logError, logInfo } from "../utils/logging.js";
import {
  downloadTelegramFile,
  getTelegramFile,
  sendTelegramMessageDetailed
} from "../utils/telegram.js";
import { handleSlashCommand } from "./commands.js";
import { processNaturalLanguageMessage } from "./messages.js";

function uint8ArrayToBase64(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

function normalizeAudioMimeType(rawMime, filePath = "") {
  const clean = String(rawMime || "").split(";")[0].trim().toLowerCase();
  if (clean && SUPPORTED_AUDIO_MIMES.has(clean)) {
    return clean === "audio/x-m4a" ? "audio/mp4" : clean;
  }
  const lowerPath = String(filePath || "").toLowerCase();
  if (lowerPath.endsWith(".ogg") || lowerPath.endsWith(".oga")) return "audio/ogg";
  if (lowerPath.endsWith(".mp3")) return "audio/mp3";
  if (lowerPath.endsWith(".wav")) return "audio/wav";
  if (lowerPath.endsWith(".m4a")) return "audio/mp4";
  if (lowerPath.endsWith(".flac")) return "audio/flac";
  if (lowerPath.endsWith(".aac")) return "audio/aac";
  if (lowerPath.endsWith(".webm")) return "audio/webm";
  return null;
}

export async function handleTelegramVoiceMessage(env, message, ctx, options = {}) {
  const chatId = String(message.chat.id);
  const media = message.voice || message.audio;
  if (!media?.file_id) return;

  if (media.file_size && Number(media.file_size) > VOICE_MAX_BYTES) {
    await sendTelegramMessageDetailed(
      env,
      chatId,
      "That voice/audio message is too large to process (max 20 MB)."
    );
    return;
  }

  try {
    const { filePath } = await getTelegramFile(env, media.file_id);
    const mimeType = normalizeAudioMimeType(media.mime_type, filePath);

    if (!mimeType) {
      await sendTelegramMessageDetailed(
        env,
        chatId,
        `Unsupported audio format (${media.mime_type || "unknown"}). Supported formats: OGG voice notes, MP3, M4A, WAV, AAC, FLAC.`
      );
      return;
    }

    const buffer = await downloadTelegramFile(env, filePath);
    const base64 = uint8ArrayToBase64(new Uint8Array(buffer));

    const transcript = await transcribeAudioWithGemini(env, {
      audioBase64: base64,
      mimeType
    });

    if (!transcript) {
      await sendTelegramMessageDetailed(
        env,
        chatId,
        "I couldn't hear any speech clearly in that audio. Please try speaking again or send text."
      );
      return;
    }

    logInfo("voice.transcribed", { chatId, mimeType, length: transcript.length });
    await saveConversation(env.DB, chatId, "user", `[Voice] ${transcript}`);

    const replyPrefix = `🎙️ Heard: "${transcript}"`;
    if (transcript.startsWith("/")) {
      const handled = await handleSlashCommand(env, chatId, transcript, ctx, options);
      if (handled) return;
    }

    await processNaturalLanguageMessage(env, chatId, transcript, ctx, {
      replyPrefix
    });
  } catch (error) {
    logError("voice.processing_failed", error, { chatId });
    await sendTelegramMessageDetailed(
      env,
      chatId,
      "I couldn't process that voice message right now. Please try again or type your message."
    );
  }
}
