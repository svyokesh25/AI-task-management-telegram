
const TELEGRAM_API = "https://api.telegram.org";
const GEMINI_API =
  "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent";

const TIME_ZONE = "Asia/Kolkata";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return Response.json({
        status: "online",
        service: "Personal AI Assistant",
        timezone: TIME_ZONE
      });
    }

    if (request.method === "POST" && url.pathname === "/telegram") {
      try {
        const update = await request.json();

        if (update.message?.text) {
          await handleTelegramMessage(update.message, env, ctx);
        }

        return new Response("OK");
      } catch (error) {
        console.error("Webhook error:", error);
        return new Response("Internal error", { status: 500 });
      }
    }

    return new Response("Not found", { status: 404 });
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runScheduledJobs(env));
  }
};

// ==========================================
// SCHEDULED JOBS
// ==========================================

async function runScheduledJobs(env) {
  await runDueReminders(env);
  await runDailyPlanner(env);
}

// ==========================================
// TELEGRAM MESSAGE HANDLER
// ==========================================

async function handleTelegramMessage(message, env, ctx) {
  const chatId = String(message.chat.id);
  const userMessage = message.text.trim();

  if (!userMessage) return;

  await saveConversation(env, chatId, "user", userMessage);

  if (userMessage === "/start") {
    await replyAndSave(
      env,
      chatId,
      "Hello! I'm your Personal AI Assistant.\n\nI can chat, remember useful information, manage tasks and send reminders.\n\nType /help to see my commands."
    );
    return;
  }

  if (userMessage === "/help") {
    await replyAndSave(
      env,
      chatId,
      `Available commands:

/start - Start assistant
/help - Show commands

/add task name - Add a task
/tasks - View tasks
/done ID - Complete a task
/delete ID - Delete a task

/memory - View saved memories
/forget - Delete all saved memories
/forget key - Delete one memory

You can also write naturally:
"Remind me to study Python at 9 PM"
"I need to finish my trading lesson tomorrow"`
    );
    return;
  }

  if (userMessage === "/memory") {
    const result = await env.DB.prepare(
      "SELECT memory_key, memory_value FROM user_memory WHERE chat_id = ? ORDER BY updated_at DESC"
    ).bind(chatId).all();

    if (!result.results.length) {
      await replyAndSave(env, chatId, "I haven't saved any memories yet.");
      return;
    }

    const output = result.results
      .map(item => `${item.memory_key}: ${item.memory_value}`)
      .join("\n");

    await replyAndSave(env, chatId, "Your saved memories:\n\n" + output);
    return;
  }

  if (userMessage === "/forget") {
    await env.DB.prepare(
      "DELETE FROM user_memory WHERE chat_id = ?"
    ).bind(chatId).run();

    await replyAndSave(
      env,
      chatId,
      "All saved memories have been deleted. Your conversation history and tasks are unchanged."
    );
    return;
  }

  if (userMessage.startsWith("/forget ")) {
    const key = userMessage.substring(8).trim();

    if (!key) {
      await replyAndSave(env, chatId, "Please provide a memory key.");
      return;
    }

    const result = await env.DB.prepare(
      "DELETE FROM user_memory WHERE chat_id = ? AND memory_key = ?"
    ).bind(chatId, key).run();

    await replyAndSave(
      env,
      chatId,
      result.meta.changes
        ? `Memory "${key}" deleted.`
        : `I couldn't find the memory "${key}".`
    );
    return;
  }

  if (userMessage.startsWith("/add ")) {
    const title = userMessage.substring(5).trim();

    if (!title) {
      await replyAndSave(env, chatId, "Please provide a task name.");
      return;
    }

    await env.DB.prepare(
      "INSERT INTO tasks (chat_id, title) VALUES (?, ?)"
    ).bind(chatId, title).run();

    await replyAndSave(env, chatId, `Task added: ${title}`);
    return;
  }

  if (userMessage === "/tasks") {
    await showTasks(env, chatId);
    return;
  }

  if (userMessage.startsWith("/done ")) {
    const id = Number(userMessage.substring(6).trim());

    if (!Number.isInteger(id) || id <= 0) {
      await replyAndSave(env, chatId, "Please provide a valid task ID.");
      return;
    }

    const result = await env.DB.prepare(
      `UPDATE tasks
       SET status = 'completed', updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND chat_id = ? AND status = 'pending'`
    ).bind(id, chatId).run();

    await replyAndSave(
      env,
      chatId,
      result.meta.changes
        ? `Task ${id} marked as completed.`
        : `Pending task ${id} was not found.`
    );
    return;
  }

  if (userMessage.startsWith("/delete ")) {
    const id = Number(userMessage.substring(8).trim());

    if (!Number.isInteger(id) || id <= 0) {
      await replyAndSave(env, chatId, "Please provide a valid task ID.");
      return;
    }

    const result = await env.DB.prepare(
      "DELETE FROM tasks WHERE id = ? AND chat_id = ?"
    ).bind(id, chatId).run();

    await replyAndSave(
      env,
      chatId,
      result.meta.changes
        ? `Task ${id} deleted.`
        : `Task ${id} was not found.`
    );
    return;
  }

  try {
    const history = await getConversationHistory(env, chatId);
    const memories = await getUserMemories(env, chatId);

    const result = await understandMessage(
      env,
      userMessage,
      history,
      memories
    );

    if (result.action === "list_tasks") {
      await showTasks(env, chatId);
      return;
    }

    if (result.action === "create_task") {
      await createNaturalLanguageTask(env, chatId, result);
      return;
    }

    const answer = result.response || "I couldn't generate a response.";

    await replyAndSave(env, chatId, answer);

    ctx.waitUntil(
      extractAndSaveMemories(env, chatId, userMessage)
    );

  } catch (error) {
    console.error("AI processing error:", error);

    await sendTelegramMessage(
      env,
      chatId,
      "I encountered an error while processing that message. Please try again."
    );
  }
}

// ==========================================
// NATURAL LANGUAGE UNDERSTANDING
// ==========================================

async function understandMessage(env, message, history, memories) {
  const now = getCurrentIST();

  const systemPrompt = `
You are the task detection and conversation engine of a personal AI assistant.

Current date and time in India:
${now}

Timezone: Asia/Kolkata (UTC+05:30).

Saved user memories:
${memories || "No saved memories."}

Detect whether the user is:
1. Creating a task.
2. Asking to view tasks.
3. Having an ordinary conversation.

Return ONLY valid JSON:

{
  "action": "chat",
  "title": null,
  "scheduled_at": null,
  "response": "Your response"
}

Allowed actions:
- chat
- create_task
- list_tasks

For create_task:
- Extract a short, clear task title.
- Convert relative dates and times using the supplied current India date and time.
- Return scheduled_at as ISO 8601 with +05:30 offset.
- Example: 2026-12-04T21:00:00+05:30
- If no reminder date/time is provided, use null.
- Do not invent a time.
- Do not create tasks for ordinary questions or casual conversation.

For list_tasks:
- Use when the user asks to see their tasks.

For chat:
- Answer naturally.
- Do not pretend a reminder has been scheduled.

Return JSON only.
`;

  const response = await fetch(
    `${GEMINI_API}?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: systemPrompt }]
        },
        contents: history.concat({
          role: "user",
          parts: [{ text: message }]
        }),
        generationConfig: {
          temperature: 0.3,
          responseMimeType: "application/json"
        }
      })
    }
  );

  const data = await response.json();

  if (!response.ok) {
    console.error("Gemini error:", data);
    throw new Error("Gemini API request failed");
  }

  const text = data.candidates?.[0]?.content?.parts
    ?.map(part => part.text || "")
    .join("");

  if (!text) throw new Error("Gemini returned an empty response");

  const parsed = JSON.parse(text);

  if (!["chat", "create_task", "list_tasks"].includes(parsed.action)) {
    return {
      action: "chat",
      response: "I couldn't understand that request. Could you rephrase it?"
    };
  }

  return parsed;
}

// ==========================================
// CREATE NATURAL LANGUAGE TASK
// ==========================================

async function createNaturalLanguageTask(env, chatId, task) {
  const title = String(task.title || "").trim();

  if (!title) {
    await replyAndSave(
      env,
      chatId,
      "I understood that you want to create a task, but couldn't identify its title."
    );
    return;
  }

  let scheduledAt = null;

  if (task.scheduled_at) {
    const parsedDate = new Date(task.scheduled_at);

    if (Number.isNaN(parsedDate.getTime())) {
      await replyAndSave(
        env,
        chatId,
        "I understood the task, but couldn't understand its date or time."
      );
      return;
    }

    if (parsedDate.getTime() <= Date.now()) {
      await replyAndSave(
        env,
        chatId,
        "That reminder time is in the past. Please provide a future date and time."
      );
      return;
    }

    scheduledAt = parsedDate.toISOString();
  }

  await env.DB.prepare(
    `INSERT INTO tasks (chat_id, title, scheduled_at)
     VALUES (?, ?, ?)`
  ).bind(chatId, title, scheduledAt).run();

  if (scheduledAt) {
    await replyAndSave(
      env,
      chatId,
      `Task created successfully.

Task: ${title}
Reminder: ${formatIST(scheduledAt)}

I'll notify you when it's due.`
    );
  } else {
    await replyAndSave(
      env,
      chatId,
      `Task added: ${title}

You haven't specified a reminder time. Tell me when you want to be reminded.`
    );
  }
}

// ==========================================
// DISPLAY TASKS
// ==========================================

async function showTasks(env, chatId) {
  const result = await env.DB.prepare(
    `SELECT id, title, scheduled_at, status
     FROM tasks
     WHERE chat_id = ?
     ORDER BY
       CASE WHEN status = 'pending' THEN 0 ELSE 1 END,
       scheduled_at ASC,
       id DESC
     LIMIT 30`
  ).bind(chatId).all();

  if (!result.results.length) {
    await replyAndSave(env, chatId, "You don't have any tasks yet.");
    return;
  }

  const output = result.results.map(task => {
    const status = task.status === "completed"
      ? "Completed"
      : "Pending";

    const time = task.scheduled_at
      ? `\nReminder: ${formatIST(task.scheduled_at)}`
      : "";

    return `#${task.id} - ${task.title}\nStatus: ${status}${time}`;
  }).join("\n\n");

  await replyAndSave(env, chatId, "Your tasks:\n\n" + output);
}

// ==========================================
// INDIVIDUAL TASK REMINDERS
// ==========================================

async function runDueReminders(env) {
  const now = new Date().toISOString();

  const result = await env.DB.prepare(
    `SELECT id, chat_id, title, scheduled_at
     FROM tasks
     WHERE status = 'pending'
       AND reminder_sent = 0
       AND scheduled_at IS NOT NULL
       AND scheduled_at <= ?
     ORDER BY scheduled_at ASC
     LIMIT 100`
  ).bind(now).all();

  for (const task of result.results) {
    try {
      const claimed = await env.DB.prepare(
        `UPDATE tasks
         SET reminder_sent = 1, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?
           AND status = 'pending'
           AND reminder_sent = 0
         RETURNING id`
      ).bind(task.id).all();

      if (!claimed.results.length) continue;

      const sent = await sendTelegramMessage(
        env,
        task.chat_id,
        `⏰ Task reminder

${task.title}

Scheduled for: ${formatIST(task.scheduled_at)}

Use /done ${task.id} when you've completed it.`
      );

      if (!sent) {
        await env.DB.prepare(
          "UPDATE tasks SET reminder_sent = 0 WHERE id = ?"
        ).bind(task.id).run();
      }

    } catch (error) {
      console.error(`Reminder error for task ${task.id}:`, error);

      await env.DB.prepare(
        "UPDATE tasks SET reminder_sent = 0 WHERE id = ?"
      ).bind(task.id).run();
    }
  }
}

// ==========================================
// DAILY 11 PM PLANNER
// ==========================================

async function runDailyPlanner(env) {
  const parts = getISTParts();

  // Run between 11:00 PM and 11:04 PM India time.
  // This allows retries if Telegram temporarily fails.
  if (parts.hour !== 23 || parts.minute > 4) return;

  const today = `${parts.year}-${parts.month}-${parts.day}`;

  // Find chats that have interacted with the bot.
  const chats = await env.DB.prepare(
    `SELECT DISTINCT chat_id
     FROM conversations`
  ).all();

  for (const item of chats.results) {
    const chatId = item.chat_id;

    try {
      // Create one planner record per chat per date.
      await env.DB.prepare(
        `INSERT OR IGNORE INTO daily_planner_log
         (chat_id, prompt_date, status)
         VALUES (?, ?, 'pending')`
      ).bind(chatId, today).run();

      const log = await env.DB.prepare(
        `SELECT status
         FROM daily_planner_log
         WHERE chat_id = ? AND prompt_date = ?`
      ).bind(chatId, today).first();

      if (!log || log.status === "sent") continue;

      const tomorrow = getTomorrowDate();

      const pendingTasks = await env.DB.prepare(
        `SELECT id, title, scheduled_at
         FROM tasks
         WHERE chat_id = ? AND status = 'pending'
         ORDER BY scheduled_at ASC
         LIMIT 10`
      ).bind(chatId).all();

      let unfinishedText = "";

      if (pendingTasks.results.length) {
        unfinishedText = "\n\nYour unfinished tasks:\n" +
          pendingTasks.results.map(task => {
            const time = task.scheduled_at
              ? ` (${formatIST(task.scheduled_at)})`
              : "";

            return `• ${task.title}${time} [ID: ${task.id}]`;
          }).join("\n");
      } else {
        unfinishedText = "\n\nYou currently have no pending tasks.";
      }

      const message =
        `🌙 Good evening!

Let's plan tomorrow (${tomorrow}).

What do you want to accomplish tomorrow?

Tell me your plans naturally. I'll help organize them and set reminders.

Example:
• Study Python at 8 AM
• Gym at 7 PM
• Finish trading lesson at 9 PM
${unfinishedText}`;

      const sent = await sendTelegramMessage(env, chatId, message);

      if (sent) {
        await env.DB.prepare(
          `UPDATE daily_planner_log
           SET status = 'sent', sent_at = CURRENT_TIMESTAMP
           WHERE chat_id = ? AND prompt_date = ?`
        ).bind(chatId, today).run();
      }

    } catch (error) {
      console.error(`Daily planner error for ${chatId}:`, error);
    }
  }
}

// ==========================================
// CONVERSATION HISTORY
// ==========================================

async function saveConversation(env, chatId, role, message) {
  await env.DB.prepare(
    `INSERT INTO conversations (chat_id, role, message)
     VALUES (?, ?, ?)`
  ).bind(chatId, role, message).run();
}

async function getConversationHistory(env, chatId) {
  const result = await env.DB.prepare(
    `SELECT role, message
     FROM conversations
     WHERE chat_id = ?
     ORDER BY id DESC
     LIMIT 10`
  ).bind(chatId).all();

  return result.results.reverse().map(item => ({
    role: item.role === "assistant" ? "model" : "user",
    parts: [{ text: item.message }]
  }));
}

// ==========================================
// PERMANENT MEMORY
// ==========================================

async function getUserMemories(env, chatId) {
  const result = await env.DB.prepare(
    `SELECT memory_key, memory_value
     FROM user_memory
     WHERE chat_id = ?
     ORDER BY updated_at DESC`
  ).bind(chatId).all();

  return result.results
    .map(item => `${item.memory_key}: ${item.memory_value}`)
    .join("\n");
}

async function extractAndSaveMemories(env, chatId, message) {
  try {
    const prompt = `
Extract only useful, relatively stable user preferences, goals,
routines, or background facts from this message.

Do not save temporary details, guesses, passwords, API keys, or secrets.
Do not invent information.
If nothing useful is present, return an empty array.

Return ONLY JSON:
{
  "memories": [
    {
      "key": "short_snake_case_key",
      "value": "short factual memory"
    }
  ]
}

User message:
${message}
`;

    const response = await fetch(
      `${GEMINI_API}?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: "application/json"
          }
        })
      }
    );

    const data = await response.json();

    if (!response.ok) {
      console.error("Memory extraction error:", data);
      return;
    }

    const text = data.candidates?.[0]?.content?.parts
      ?.map(part => part.text || "")
      .join("");

    if (!text) return;

    const parsed = JSON.parse(text);

    for (const memory of parsed.memories || []) {
      const key = String(memory.key || "").trim().toLowerCase();
      const value = String(memory.value || "").trim();

      if (!key || !value || key.length > 100 || value.length > 1000) {
        continue;
      }

      await env.DB.prepare(
        `INSERT INTO user_memory
         (chat_id, memory_key, memory_value)
         VALUES (?, ?, ?)
         ON CONFLICT(chat_id, memory_key)
         DO UPDATE SET
           memory_value = excluded.memory_value,
           updated_at = CURRENT_TIMESTAMP`
      ).bind(chatId, key, value).run();
    }

  } catch (error) {
    console.error("Memory extraction failed:", error);
  }
}

// ==========================================
// TELEGRAM HELPERS
// ==========================================

async function replyAndSave(env, chatId, text) {
  await sendTelegramMessage(env, chatId, text);
  await saveConversation(env, chatId, "assistant", text);
}

async function sendTelegramMessage(env, chatId, text) {
  const chunks = splitMessage(String(text), 4000);
  let allSent = true;

  for (const chunk of chunks) {
    try {
      const response = await telegramRequest(env, "sendMessage", {
        chat_id: chatId,
        text: chunk
      });

      if (!response.ok) {
        console.error("Telegram send failed:", response);
        allSent = false;
      }
    } catch (error) {
      console.error("Telegram request failed:", error);
      allSent = false;
    }
  }

  return allSent;
}

async function telegramRequest(env, method, body) {
  const response = await fetch(
    `${TELEGRAM_API}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    }
  );

  return await response.json();
}

function splitMessage(text, maxLength) {
  const chunks = [];

  while (text.length > maxLength) {
    let splitAt = text.lastIndexOf("\n", maxLength);

    if (splitAt < maxLength / 2) {
      splitAt = maxLength;
    }

    chunks.push(text.slice(0, splitAt));
    text = text.slice(splitAt).trimStart();
  }

  if (text.length) chunks.push(text);

  return chunks;
}

// ==========================================
// TIMEZONE HELPERS
// ==========================================

function getISTParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23"
  }).formatToParts(date);

  const values = {};

  for (const part of parts) {
    if (part.type !== "literal") {
      values[part.type] = part.value;
    }
  }

  return {
    year: values.year,
    month: values.month,
    day: values.day,
    hour: Number(values.hour),
    minute: Number(values.minute),
    second: Number(values.second)
  };
}

function getCurrentIST() {
  const p = getISTParts();

  return `${p.year}-${p.month}-${p.day} ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}:${String(p.second).padStart(2, "0")} UTC+05:30`;
}

function getTomorrowDate() {
  const p = getISTParts();

  const tomorrow = new Date(Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day) + 1
  ));

  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "UTC",
    day: "2-digit",
    month: "short",
    year: "numeric"
  }).format(tomorrow);
}

function formatIST(dateValue) {
  if (!dateValue) return "Not scheduled";

  const date = new Date(dateValue);

  if (Number.isNaN(date.getTime())) return "Invalid date";

  return new Intl.DateTimeFormat("en-IN", {
    timeZone: TIME_ZONE,
    dateStyle: "medium",
    timeStyle: "short",
    hour12: true
  }).format(date);
}
