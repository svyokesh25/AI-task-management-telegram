import { describe, it, expect } from "vitest";
import { createTestD1Database } from "./helpers/d1-mock.js";
import {
  daysInMonth,
  getISTDateString,
  isLeapYear,
  istDateTimeToUTCISO,
  parseScheduledAtToUTCISO
} from "../src/utils/timezone.js";
import {
  computeNextOccurrenceDate,
  createRecurringSchedule,
  runRecurringScheduler
} from "../src/tasks/recurring-service.js";
import { listTasks } from "../src/database/tasks.js";

describe("Timezone & Calendar Math (IST <-> UTC)", () => {
  it("converts IST date/time accurately to UTC ISO", () => {
    // 2026-12-08 21:00 IST == 2026-12-08 15:30 UTC
    expect(istDateTimeToUTCISO("2026-12-08", "21:00")).toBe("2026-12-08T15:30:00.000Z");
    // 2026-12-09 01:00 IST == 2026-12-08 19:30 UTC
    expect(istDateTimeToUTCISO("2026-12-09", "01:00")).toBe("2026-12-08T19:30:00.000Z");
  });

  it("treats naive datetime strings as IST (+05:30), never UTC", () => {
    expect(parseScheduledAtToUTCISO("2026-12-08T21:00:00")).toBe("2026-12-08T15:30:00.000Z");
    expect(parseScheduledAtToUTCISO("2026-12-08T21:00:00+05:30")).toBe("2026-12-08T15:30:00.000Z");
    expect(parseScheduledAtToUTCISO("2026-02-30T10:00:00+05:30")).toBeNull();
  });

  it("detects leap years and days in month correctly", () => {
    expect(isLeapYear(2024)).toBe(true);
    expect(isLeapYear(2026)).toBe(false);
    expect(isLeapYear(2028)).toBe(true);
    expect(isLeapYear(2100)).toBe(false);
    expect(daysInMonth(2026, 2)).toBe(28);
    expect(daysInMonth(2028, 2)).toBe(29);
  });

  it("formats IST calendar dates cleanly", () => {
    expect(getISTDateString(new Date("2026-12-08T19:00:00.000Z"))).toBe("2026-12-09");
  });
});

describe("Recurring Tasks & Edge Cases", () => {
  it("preserves original 31st monthly target day across Feb (non-leap & leap) and March", () => {
    const rule = {
      recurrence_type: "monthly",
      recurrence_days: "31",
      scheduled_time: "09:00",
      start_date: "2026-01-31",
      end_date: null
    };
    expect(computeNextOccurrenceDate(rule, "2026-01-31")).toBe("2026-01-31");
    expect(computeNextOccurrenceDate(rule, "2026-02-01")).toBe("2026-02-28");
    expect(computeNextOccurrenceDate(rule, "2026-03-01")).toBe("2026-03-31");
    expect(computeNextOccurrenceDate(rule, "2028-02-01")).toBe("2028-02-29");
    expect(computeNextOccurrenceDate(rule, "2028-03-01")).toBe("2028-03-31");
  });

  it("supports weekly selected days and end dates without duplicate occurrences", async () => {
    const db = createTestD1Database();
    // 2026-12-08 is Tuesday
    const now = new Date("2026-12-08T04:00:00.000Z"); // 09:30 IST Tuesday
    const rule = await createRecurringSchedule(
      db,
      {
        chatId: "1001",
        title: "Study",
        recurrenceType: "weekly",
        recurrenceDays: JSON.stringify(["mon", "wed", "fri"]),
        scheduledTime: "21:00",
        startDate: "2026-12-08",
        endDate: "2026-12-12"
      },
      now
    );

    // Wed Dec 9 materialized within 48h lookahead; Fri Dec 11 remains scheduled next
    expect(rule.active).toBe(1);
    // Run scheduler twice concurrently/repeatedly -> should not duplicate Wednesday Dec 9 occurrence
    await runRecurringScheduler(db, now);
    await runRecurringScheduler(db, now);

    const tasks = await listTasks(db, "1001", { status: "all" });
    expect(tasks.length).toBe(1);
    expect(tasks[0].title).toBe("Study");
    expect(tasks[0].scheduled_at).toBe("2026-12-09T15:30:00.000Z");

    // Advance to Dec 10 -> Fri Dec 11 materializes, then rule deactivates after endDate Dec 12
    await runRecurringScheduler(db, new Date("2026-12-10T04:00:00.000Z"));
    const tasksAfter = await listTasks(db, "1001", { status: "all" });
    expect(tasksAfter.length).toBe(2);
    const updatedRule = await db.prepare("SELECT active, next_run_at FROM recurring_tasks WHERE id = ?").bind(rule.id).first();
    expect(updatedRule.active).toBe(0);
    expect(updatedRule.next_run_at).toBeNull();
  });
});
