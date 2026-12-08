import { IST_OFFSET_MINUTES, TIME_ZONE } from "../config.js";

const WEEKDAY_MAP = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6
};

export function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function daysInMonth(year, month) {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if ([4, 6, 9, 11].includes(month)) return 30;
  return 31;
}

export function isValidDateParts(year, month, day) {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day)
  ) {
    return false;
  }
  if (year < 1970 || year > 2100) return false;
  if (month < 1 || month > 12) return false;
  return day >= 1 && day <= daysInMonth(year, month);
}

export function isValidDateString(value) {
  if (typeof value !== "string") return false;
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return false;
  return isValidDateParts(Number(match[1]), Number(match[2]), Number(match[3]));
}

export function isValidTimeString(value) {
  if (typeof value !== "string") return false;
  const match = value.match(/^(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return false;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = Number(match[3] ?? "0");
  return hour <= 23 && minute <= 59 && second <= 59;
}

export function getISTParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIME_ZONE,
    weekday: "short",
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
    yearNum: Number(values.year),
    monthNum: Number(values.month),
    dayNum: Number(values.day),
    hour: Number(values.hour),
    minute: Number(values.minute),
    second: Number(values.second),
    weekday: WEEKDAY_MAP[values.weekday] ?? 0
  };
}

export function getISTDateString(date = new Date()) {
  const p = getISTParts(date);
  return `${p.year}-${p.month}-${p.day}`;
}

export function getISTTimeString(date = new Date()) {
  const p = getISTParts(date);
  return `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
}

export function getCurrentIST(date = new Date()) {
  const p = getISTParts(date);
  return `${p.year}-${p.month}-${p.day} ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}:${String(p.second).padStart(2, "0")} UTC+05:30`;
}

export function addDaysToDateString(dateStr, days) {
  if (!isValidDateString(dateStr)) {
    throw new Error(`Invalid date string: ${dateStr}`);
  }
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

export function getWeekdayForISTDate(dateStr) {
  if (!isValidDateString(dateStr)) {
    throw new Error(`Invalid date string: ${dateStr}`);
  }
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export function getTomorrowISTDateString(date = new Date()) {
  return addDaysToDateString(getISTDateString(date), 1);
}

export function getTomorrowDateLabel(date = new Date()) {
  return formatISTDateLabel(getTomorrowISTDateString(date));
}

export function istDateTimeToUTCISO(dateStr, timeStr) {
  if (!isValidDateString(dateStr) || !isValidTimeString(timeStr)) {
    return null;
  }
  const [y, m, d] = dateStr.split("-").map(Number);
  const [hh, mm, ss = "0"] = timeStr.split(":");
  const utcMs =
    Date.UTC(y, m - 1, d, Number(hh), Number(mm), Number(ss)) -
    IST_OFFSET_MINUTES * 60 * 1000;
  return new Date(utcMs).toISOString();
}

/**
 * Parses an ISO or local IST datetime string into a normalized UTC ISO string.
 * Naive strings without timezone offset are explicitly interpreted as Asia/Kolkata (+05:30).
 */
export function parseScheduledAtToUTCISO(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  // Explicit timezone offset or Z
  const tzMatch = trimmed.match(
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/i
  );
  if (tzMatch) {
    const [, y, m, d, hh, mm, ss = "00"] = tzMatch;
    if (!isValidDateParts(Number(y), Number(m), Number(d))) return null;
    if (Number(hh) > 23 || Number(mm) > 59 || Number(ss) > 59) return null;
    const parsed = new Date(trimmed.replace(" ", "T"));
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }

  // Naive datetime -> treat as IST (+05:30)
  const naiveMatch = trimmed.match(
    /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?)$/
  );
  if (naiveMatch) {
    return istDateTimeToUTCISO(naiveMatch[1], naiveMatch[2]);
  }

  // Date only -> 09:00 IST default? No, caller should decide if date-only is allowed; return null here.
  return null;
}

export function getISTDayRangeUTC(dateStr) {
  const startUTC = istDateTimeToUTCISO(dateStr, "00:00:00");
  const nextDay = addDaysToDateString(dateStr, 1);
  const endUTC = istDateTimeToUTCISO(nextDay, "00:00:00");
  return { startUTC, endUTC };
}

export function getISTWeekRangeUTC(date = new Date(), weeksAgo = 0) {
  const todayStr = getISTDateString(date);
  const weekday = getWeekdayForISTDate(todayStr); // 0=Sun..6=Sat
  const daysSinceMonday = (weekday + 6) % 7;
  const mondayStr = addDaysToDateString(
    todayStr,
    -daysSinceMonday - weeksAgo * 7
  );
  const nextMondayStr = addDaysToDateString(mondayStr, 7);
  return {
    startDate: mondayStr,
    endDate: addDaysToDateString(mondayStr, 6),
    startUTC: istDateTimeToUTCISO(mondayStr, "00:00:00"),
    endUTC: istDateTimeToUTCISO(nextMondayStr, "00:00:00")
  };
}

export function getISTMonthRangeUTC(date = new Date()) {
  const p = getISTParts(date);
  const startDate = `${p.year}-${p.month}-01`;
  const lastDay = daysInMonth(p.yearNum, p.monthNum);
  const endDate = `${p.year}-${p.month}-${String(lastDay).padStart(2, "0")}`;
  const nextDay = addDaysToDateString(endDate, 1);
  return {
    startDate,
    endDate,
    startUTC: istDateTimeToUTCISO(startDate, "00:00:00"),
    endUTC: istDateTimeToUTCISO(nextDay, "00:00:00")
  };
}

export function normalizeDateTimestampUTC(value) {
  if (!value) return null;
  const str = String(value).trim();
  // Handle SQLite CURRENT_TIMESTAMP "YYYY-MM-DD HH:MM:SS" (which is UTC)
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(str)) {
    const dt = new Date(str.replace(" ", "T") + "Z");
    return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
  }
  const dt = new Date(str);
  return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
}

export function formatIST(dateValue) {
  if (!dateValue) return "Not scheduled";
  const iso = normalizeDateTimestampUTC(dateValue) || dateValue;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "Invalid date";

  return new Intl.DateTimeFormat("en-IN", {
    timeZone: TIME_ZONE,
    dateStyle: "medium",
    timeStyle: "short",
    hour12: true
  }).format(date);
}

export function formatISTTime(dateValue) {
  if (!dateValue) return "";
  const iso = normalizeDateTimestampUTC(dateValue) || dateValue;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: TIME_ZONE,
    timeStyle: "short",
    hour12: true
  }).format(date);
}

export function formatISTDateLabel(dateStr) {
  if (!isValidDateString(dateStr)) return dateStr;
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "UTC",
    day: "2-digit",
    month: "short",
    year: "numeric"
  }).format(new Date(Date.UTC(y, m - 1, d)));
}

export function minutesSinceMidnightIST(date = new Date()) {
  const p = getISTParts(date);
  return p.hour * 60 + p.minute;
}

export function parseHHMMToMinutes(hhmm) {
  if (typeof hhmm !== "string") return null;
  const m = hhmm.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}
