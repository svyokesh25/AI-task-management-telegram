import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import worker from "../src/index.js";
import { createTestD1Database } from "./helpers/d1-mock.js";
import { issueDashboardLoginToken } from "../src/database/sessions.js";
import { createTask } from "../src/database/tasks.js";

describe("Security, Voice Messages & Dashboard Auth Isolation", () => {
  let db;
  let env;
  let sentMessages;

  beforeEach(() => {
    db = createTestD1Database();
    sentMessages = [];
    env = {
      DB: db,
      GEMINI_API_KEY: "gem-secret",
      TELEGRAM_BOT_TOKEN: "123456:tg-secret",
      TELEGRAM_WEBHOOK_SECRET: "super-secret-hook",
      ALLOWED_CHAT_IDS: "1111,2222"
    };

    vi.stubGlobal("fetch", async (url, init) => {
      const u = String(url);
      if (u.includes("/getFile")) {
        return new Response(
          JSON.stringify({ ok: true, result: { file_path: "voice/file_1.oga", file_size: 1200 } }),
          { status: 200 }
        );
      }
      if (u.includes("/file/bot")) {
        return new Response(new Uint8Array([79, 103, 103, 83]), { status: 200 });
      }
      if (u.includes("api.telegram.org")) {
        sentMessages.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ ok: true, result: { message_id: sentMessages.length } }), { status: 200 });
      }
      if (u.includes("generativelanguage.googleapis.com")) {
        const body = JSON.parse(init.body);
        const hasAudio = JSON.stringify(body).includes("inlineData");
        if (hasAudio) {
          return new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: JSON.stringify({ transcript: "Remind me to go to the gym tomorrow at 7 AM" }) }] } }]
            }),
            { status: 200 }
          );
        }
        return new Response(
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
                            scheduled_at: "2028-12-09T07:00:00+05:30",
                            duration_minutes: 60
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
      }
      return new Response("Not mocked", { status: 500 });
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("rejects invalid webhook secrets, unauthorized chats, duplicate updates, and oversized messages", async () => {
    // 1. Bad secret -> 401
    const badSecretRes = await worker.fetch(
      new Request("https://example.workers.dev/telegram", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": "wrong" },
        body: JSON.stringify({ update_id: 1, message: { chat: { id: 1111 }, text: "hi" } })
      }),
      env,
      { waitUntil: () => {} }
    );
    expect(badSecretRes.status).toBe(401);

    // 2. Unauthorized chat ID -> ignored safely without processing
    await worker.fetch(
      new Request("https://example.workers.dev/telegram", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": "super-secret-hook" },
        body: JSON.stringify({ update_id: 2, message: { chat: { id: 9999 }, text: "/tasks" } })
      }),
      env,
      { waitUntil: () => {} }
    );
    expect(sentMessages.length).toBe(0);

    // 3. Duplicate update_id -> processed only once
    const dupPayload = JSON.stringify({ update_id: 3, message: { chat: { id: 1111 }, text: "/start" } });
    for (let i = 0; i < 2; i += 1) {
      await worker.fetch(
        new Request("https://example.workers.dev/telegram", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": "super-secret-hook" },
          body: dupPayload
        }),
        env,
        { waitUntil: () => {} }
      );
    }
    expect(sentMessages.length).toBe(1);

    // 4. Excessively long message -> rejected politely
    await worker.fetch(
      new Request("https://example.workers.dev/telegram", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": "super-secret-hook" },
        body: JSON.stringify({ update_id: 4, message: { chat: { id: 1111 }, text: "a".repeat(10005) } })
      }),
      env,
      { waitUntil: () => {} }
    );
    expect(sentMessages.at(-1).text).toContain("too long");
  });

  it("processes Telegram voice messages end-to-end via Gemini transcription and NLU", async () => {
    const res = await worker.fetch(
      new Request("https://example.workers.dev/telegram", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "super-secret-hook"
        },
        body: JSON.stringify({
          update_id: 10,
          message: {
            message_id: 10,
            chat: { id: 1111, type: "private" },
            voice: { file_id: "voice_abc", mime_type: "audio/ogg", file_size: 1200 }
          }
        })
      }),
      env,
      { waitUntil: () => {} }
    );

    expect(res.status).toBe(200);
    expect(sentMessages.at(-1).text).toContain("Heard: \"Remind me to go to the gym tomorrow at 7 AM\"");
    expect(sentMessages.at(-1).text).toContain("Go to the gym");
  });

  it("enforces dashboard authentication, one-time token exchange, and strict user data isolation", async () => {
    await createTask(db, { chatId: "1111", title: "User 1111 private task" });
    const t2 = await createTask(db, { chatId: "2222", title: "User 2222 private task" });

    // Unauthenticated API -> 401
    const unauth = await worker.fetch(
      new Request("https://example.workers.dev/api/tasks"),
      env,
      { waitUntil: () => {} }
    );
    expect(unauth.status).toBe(401);

    // Issue login token for chat 1111 and exchange
    const issued = await issueDashboardLoginToken(db, "1111");
    const exchRes = await worker.fetch(
      new Request("https://example.workers.dev/api/auth/exchange", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: issued.token })
      }),
      env,
      { waitUntil: () => {} }
    );
    expect(exchRes.status).toBe(200);
    const { sessionToken } = await exchRes.json();

    // Token cannot be reused
    const reuseRes = await worker.fetch(
      new Request("https://example.workers.dev/api/auth/exchange", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: issued.token })
      }),
      env,
      { waitUntil: () => {} }
    );
    expect(reuseRes.status).toBe(401);

    // User 1111 only sees own tasks, cannot modify/delete user 2222's task
    const listRes = await worker.fetch(
      new Request("https://example.workers.dev/api/tasks", {
        headers: { Authorization: `Bearer ${sessionToken}` }
      }),
      env,
      { waitUntil: () => {} }
    );
    const { tasks } = await listRes.json();
    expect(tasks.length).toBe(1);
    expect(tasks[0].title).toBe("User 1111 private task");

    const crossDelete = await worker.fetch(
      new Request(`https://example.workers.dev/api/tasks/${t2.id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${sessionToken}` }
      }),
      env,
      { waitUntil: () => {} }
    );
    expect(crossDelete.status).toBe(404);

    // SQL injection attempt in search parameter -> safely parameterized
    const sqliRes = await worker.fetch(
      new Request("https://example.workers.dev/api/tasks?search=' OR '1'='1", {
        headers: { Authorization: `Bearer ${sessionToken}` }
      }),
      env,
      { waitUntil: () => {} }
    );
    expect(sqliRes.status).toBe(200);
    expect((await sqliRes.json()).tasks.length).toBe(0);

    // Ongoing -> Completed lifecycle via Dashboard API
    const t1 = tasks[0];
    const startRes = await worker.fetch(
      new Request(`https://example.workers.dev/api/tasks/${t1.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${sessionToken}` },
        body: JSON.stringify({ status: "ongoing" })
      }),
      env,
      { waitUntil: () => {} }
    );
    expect((await startRes.json()).task.status).toBe("ongoing");

    const compRes = await worker.fetch(
      new Request(`https://example.workers.dev/api/tasks/${t1.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${sessionToken}` },
        body: JSON.stringify({ status: "completed" })
      }),
      env,
      { waitUntil: () => {} }
    );
    expect(compRes.status).toBe(200);
    expect((await compRes.json()).task.status).toBe("completed");

    // Health check endpoint
    const healthRes = await worker.fetch(
      new Request("https://example.workers.dev/health"),
      env,
      { waitUntil: () => {} }
    );
    expect(healthRes.status).toBe(200);
    const health = await healthRes.json();
    expect(health.status).toBe("healthy");
    expect(health.database).toBe("ok");
  });
});
