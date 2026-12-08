import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import worker from "../src/index.js";
import { createTestD1Database } from "./helpers/d1-mock.js";
import { listTasks } from "../src/database/tasks.js";
import { listMemories } from "../src/database/memories.js";
import { getConversationHistory } from "../src/database/conversations.js";

function makeTelegramUpdate(updateId, chatId, text) {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      chat: { id: Number(chatId), type: "private" },
      from: { id: Number(chatId), first_name: "Test" },
      text
    }
  };
}

describe("Telegram Commands, Multi-Task NLU, Conflicts, Memory & Gemini Resilience", () => {
  let db;
  let env;
  let sentMessages;
  let geminiResponder;

  beforeEach(() => {
    db = createTestD1Database();
    sentMessages = [];
    geminiResponder = async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: JSON.stringify({ action: "chat", response: "Hello!" }) }]
              }
            }
          ]
        }),
        { status: 200 }
      );

    env = {
      DB: db,
      GEMINI_API_KEY: "test-gemini-key",
      TELEGRAM_BOT_TOKEN: "123456:test-telegram-token",
      TELEGRAM_WEBHOOK_SECRET: "wh-secret-123"
    };

    vi.stubGlobal("fetch", async (url, init) => {
      const urlStr = String(url);
      if (urlStr.includes("api.telegram.org")) {
        const body = init?.body ? JSON.parse(init.body) : {};
        sentMessages.push({ method: urlStr.split("/").pop(), body });
        return new Response(
          JSON.stringify({ ok: true, result: { message_id: sentMessages.length } }),
          { status: 200 }
        );
      }
      if (urlStr.includes("generativelanguage.googleapis.com")) {
        return await geminiResponder(urlStr, init);
      }
      return new Response("Not mocked", { status: 500 });
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function sendWebhook(update, secret = "wh-secret-123") {
    const waitPromises = [];
    const ctx = { waitUntil: (p) => waitPromises.push(p) };
    const req = new Request("https://example.workers.dev/telegram", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(secret ? { "X-Telegram-Bot-Api-Secret-Token": secret } : {})
      },
      body: JSON.stringify(update)
    });
    const res = await worker.fetch(req, env, ctx);
    await Promise.allSettled(waitPromises);
    return res;
  }

  it("handles all core slash commands cleanly", async () => {
    const cmds = [
      "/start",
      "/help",
      "/add Buy groceries | 2026-12-20 18:00 | 45",
      "/tasks",
      "/today",
      "/tomorrow",
      "/edit 1 | Buy organic groceries",
      "/reschedule 1 | 2026-12-21 19:00",
      "/search organic",
      "/done 1",
      "/add Temp task",
      "/delete 2",
      "/repeat daily | 07:00 | Morning meditation",
      "/repeat",
      "/repeat stop 1",
      "/remember preferred_language | Python",
      "/memory",
      "/forget preferred_language",
      "/forget",
      "/stats",
      "/weekly",
      "/monthly",
      "/goals",
      "/goal add Learn Rust | 2027-01-31",
      "/goal done 1",
      "/settings",
      "/settings lead 15",
      "/dashboard"
    ];

    for (let i = 0; i < cmds.length; i += 1) {
      const res = await sendWebhook(makeTelegramUpdate(100 + i, "5001", cmds[i]));
      expect(res.status).toBe(200);
    }

    expect(sentMessages.length).toBe(cmds.length);
    const tasks = await listTasks(db, "5001", { status: "all" });
    expect(tasks.some((t) => t.title === "Buy organic groceries" && t.status === "completed")).toBe(true);
    expect(tasks.some((t) => t.title === "Temp task")).toBe(false);
    expect(sentMessages.at(-1).body.text).toContain("/dashboard/?token=");
  });

  it("creates multiple tasks from a single natural-language message and detects conflicts", async () => {
    geminiResponder = async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      action: "create_tasks",
                      tasks: [
                        {
                          title: "Go to the gym",
                          scheduled_at: "2028-12-09T19:00:00+05:30",
                          duration_minutes: 60,
                          category: "health"
                        },
                        {
                          title: "Study Python",
                          scheduled_at: "2028-12-09T21:00:00+05:30",
                          duration_minutes: 60,
                          category: "study"
                        }
                      ]
                    })
                  }
                ]
              }
            }
          ]
        }),
        { status: 200 }
      );

    await sendWebhook(
      makeTelegramUpdate(200, "5002", "Tomorrow I need to study Python at 9 PM and go to the gym at 7 PM.")
    );

    const tasks = await listTasks(db, "5002", { status: "all" });
    expect(tasks.length).toBe(2);
    expect(sentMessages.at(-1).body.text).toContain("Created 2 tasks");

    // Overlapping task at 19:30 conflicts with 19:00-20:00 gym
    geminiResponder = async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      action: "create_tasks",
                      tasks: [
                        {
                          title: "Team call",
                          scheduled_at: "2028-12-09T19:30:00+05:30",
                          duration_minutes: 30
                        }
                      ]
                    })
                  }
                ]
              }
            }
          ]
        }),
        { status: 200 }
      );

    await sendWebhook(makeTelegramUpdate(201, "5002", "Schedule team call tomorrow at 7:30 PM"));
    expect(sentMessages.at(-1).body.text).toContain("Schedule conflict detected");
    expect((await listTasks(db, "5002", { status: "all" })).length).toBe(2);

    // Confirm keeping both
    await sendWebhook(makeTelegramUpdate(202, "5002", "yes"));
    expect((await listTasks(db, "5002", { status: "all" })).length).toBe(3);
  });

  it("blocks storing secrets in memory and normalizes conversation history", async () => {
    await sendWebhook(makeTelegramUpdate(300, "5003", "/remember api_key | AIzaSyDummySecretKey1234567890"));
    expect(sentMessages.at(-1).body.text).toContain("cannot store passwords, API keys");
    expect((await listMemories(db, "5003")).length).toBe(0);

    await sendWebhook(makeTelegramUpdate(301, "5003", "hello"));
    const hist = await getConversationHistory(db, "5003");
    expect(hist[0].role).toBe("user");
  });

  it("handles Gemini 429 quota errors, timeouts, and invalid JSON gracefully", async () => {
    geminiResponder = async () =>
      new Response(JSON.stringify({ error: { message: "Quota exceeded" } }), { status: 429 });
    await sendWebhook(makeTelegramUpdate(400, "5004", "Explain recursion"));
    expect(sentMessages.at(-1).body.text).toContain("rate limit");

    geminiResponder = async () => {
      const e = new Error("The operation timed out");
      e.name = "TimeoutError";
      throw e;
    };
    await sendWebhook(makeTelegramUpdate(401, "5004", "Explain DP"));
    expect(sentMessages.at(-1).body.text).toContain("took too long");

    geminiResponder = async () =>
      new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "not json at all" }] } }]
        }),
        { status: 200 }
      );
    await sendWebhook(makeTelegramUpdate(402, "5004", "Hello"));
    expect(sentMessages.at(-1).body.text).toContain("unclear response");
  });
});
