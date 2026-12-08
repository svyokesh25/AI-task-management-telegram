import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { runScheduledJobs } from "../src/index.js";
import { createTestD1Database } from "./helpers/d1-mock.js";
import { createTask, completeTask, getTaskById } from "../src/database/tasks.js";
import { saveConversation } from "../src/database/conversations.js";
import { enqueueTaskReminder, runDueReminders } from "../src/reminders/reminder-service.js";
import { runDailyPlanner } from "../src/planner/daily-planner.js";
import { runMorningSummaries } from "../src/planner/morning-summary.js";
import { runTaskFollowUps } from "../src/planner/follow-ups.js";
import { computeAnalytics, runWeeklyReports } from "../src/planner/weekly-report.js";
import { getISTWeekRangeUTC } from "../src/utils/timezone.js";

describe("Smart Reminders, Notification Retries & Personal Planner", () => {
  let db;
  let env;
  let sent;
  let telegramMode;

  beforeEach(() => {
    db = createTestD1Database();
    sent = [];
    telegramMode = "ok";
    env = {
      DB: db,
      TELEGRAM_BOT_TOKEN: "123:abc",
      GEMINI_API_KEY: "gem-test"
    };

    vi.stubGlobal("fetch", async (url, init) => {
      if (String(url).includes("api.telegram.org")) {
        const body = JSON.parse(init.body);
        if (telegramMode === "fail_transient") {
          return new Response(JSON.stringify({ ok: false, error_code: 503, description: "Service Unavailable" }), { status: 503 });
        }
        if (telegramMode === "fail_permanent") {
          return new Response(JSON.stringify({ ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" }), { status: 403 });
        }
        sent.push(body);
        return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), { status: 200 });
      }
      return new Response("Not mocked", { status: 500 });
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("delivers reminders with lead time, prevents duplicates, and retries transient failures", async () => {
    const taskTime = "2026-12-08T15:30:00.000Z"; // 9:00 PM IST
    const task = await createTask(db, {
      chatId: "7001",
      title: "Python study",
      scheduledAt: taskTime,
      durationMinutes: 60
    });
    await enqueueTaskReminder(db, task, { reminder_lead_minutes: 10 }, new Date("2026-12-08T14:00:00.000Z"));

    // At 8:50 PM IST (15:20Z) -> transient failure should NOT mark reminder_sent = 1
    telegramMode = "fail_transient";
    const t1 = new Date("2026-12-08T15:20:00.000Z");
    await runDueReminders(env, t1);
    expect(sent.length).toBe(0);
    expect((await getTaskById(db, "7001", task.id)).reminder_sent).toBe(0);

    const logRow1 = await db.prepare("SELECT * FROM notification_log WHERE task_id = ?").bind(task.id).first();
    expect(logRow1.status).toBe("retry");
    expect(logRow1.attempts).toBe(1);

    // 2 minutes later (15:22Z), Telegram recovers -> delivers once
    telegramMode = "ok";
    const t2 = new Date("2026-12-08T15:22:00.000Z");
    await runDueReminders(env, t2);
    await runDueReminders(env, t2); // second run must not duplicate
    expect(sent.length).toBe(1);
    expect(sent[0].text).toContain("Python study");
    expect(sent[0].text).toContain("starts in 10 minutes");
    expect((await getTaskById(db, "7001", task.id)).reminder_sent).toBe(1);
  });

  it("moves permanently failing notifications to dead_letter without infinite retries", async () => {
    const task = await createTask(db, {
      chatId: "7002",
      title: "Blocked user task",
      scheduledAt: "2026-12-08T10:00:00.000Z"
    });
    await enqueueTaskReminder(db, task, { reminder_lead_minutes: 0 }, new Date("2026-12-08T09:50:00.000Z"));

    telegramMode = "fail_permanent";
    await runDueReminders(env, new Date("2026-12-08T10:00:00.000Z"));

    const row = await db.prepare("SELECT status, attempts FROM notification_log WHERE task_id = ?").bind(task.id).first();
    expect(row.status).toBe("dead_letter");
    expect(row.attempts).toBe(1);
  });

  it("runs 11 PM planner (even after 23:04 missed window), morning summary, follow-up, and weekly report once each", async () => {
    await saveConversation(db, "8001", "user", "Hi");
    await createTask(db, {
      chatId: "8001",
      title: "Morning Gym",
      scheduledAt: "2026-12-08T01:30:00.000Z", // 07:00 IST Dec 8
      durationMinutes: 60,
      category: "health"
    });

    // Morning summary at 07:05 IST (01:35Z)
    await runMorningSummaries(env, new Date("2026-12-08T01:35:00.000Z"));
    await runMorningSummaries(env, new Date("2026-12-08T01:36:00.000Z"));
    expect(sent.length).toBe(1);
    expect(sent[0].text).toContain("Morning Gym");

    // Completion follow-up after task end (08:00 IST) + 15m -> 08:20 IST (02:50Z)
    await runTaskFollowUps(env, new Date("2026-12-08T02:50:00.000Z"));
    await runTaskFollowUps(env, new Date("2026-12-08T02:55:00.000Z"));
    expect(sent.length).toBe(2);
    expect(sent[1].text).toContain("Did you complete \"Morning Gym\"");

    // Mark completed for weekly stats
    await completeTask(db, "8001", 1);

    // 11 PM planner recovered at 23:15 IST (17:45Z)
    await runDailyPlanner(env, new Date("2026-12-08T17:45:00.000Z"));
    await runDailyPlanner(env, new Date("2026-12-08T17:46:00.000Z"));
    expect(sent.length).toBe(3);
    expect(sent[2].text).toContain("What is your plan for tomorrow");

    // Weekly report on Sunday Dec 13 at 20:05 IST (14:35Z)
    const sundayEvening = new Date("2026-12-13T14:35:00.000Z");
    await runWeeklyReports(env, sundayEvening);
    await runWeeklyReports(env, sundayEvening);
    expect(sent.length).toBe(4);
    expect(sent[3].text).toContain("Weekly Productivity Report");
    expect(sent[3].text).toContain("Completion rate: 100%");

    const stats = await computeAnalytics(db, "8001", getISTWeekRangeUTC(sundayEvening, 0), sundayEvening);
    expect(stats.completed).toBe(1);
    expect(stats.total).toBe(1);
  });
});
