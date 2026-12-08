import { logError } from "../utils/logging.js";

export async function runQueryAll(db, sql, params = []) {
  try {
    const res = await db.prepare(sql).bind(...params).all();
    return res.results || [];
  } catch (error) {
    logError("db.query_all_failed", error, { sql: sql.slice(0, 120) });
    throw error;
  }
}

export async function runQueryFirst(db, sql, params = []) {
  try {
    return await db.prepare(sql).bind(...params).first();
  } catch (error) {
    logError("db.query_first_failed", error, { sql: sql.slice(0, 120) });
    throw error;
  }
}

export async function runExec(db, sql, params = []) {
  try {
    return await db.prepare(sql).bind(...params).run();
  } catch (error) {
    logError("db.exec_failed", error, { sql: sql.slice(0, 120) });
    throw error;
  }
}

export async function pingDatabase(db) {
  const row = await runQueryFirst(db, "SELECT 1 AS ok");
  return row?.ok === 1;
}
