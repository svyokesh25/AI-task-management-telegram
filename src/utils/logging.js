const SECRET_PATTERNS = [
  /bot\d{6,}:[A-Za-z0-9_-]{20,}/g,
  /AIza[0-9A-Za-z_-]{20,}/g,
  /(Bearer\s+)[A-Za-z0-9._-]+/gi,
  /([?&]key=)[^&\s]+/gi
];

export function redactString(input) {
  let out = String(input ?? "");
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (_, prefix) =>
      prefix ? `${prefix}[REDACTED]` : "[REDACTED]"
    );
  }
  return out;
}

export function sanitizeLogData(value, depth = 0) {
  if (depth > 4) return "[truncated]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactString(value).slice(0, 1000);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message),
      status: value.status ?? undefined
    };
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeLogData(item, depth + 1));
  }
  if (typeof value === "object") {
    const clean = {};
    for (const [k, v] of Object.entries(value)) {
      if (/token|secret|password|api_?key|authorization/i.test(k)) {
        clean[k] = "[REDACTED]";
      } else {
        clean[k] = sanitizeLogData(v, depth + 1);
      }
    }
    return clean;
  }
  return String(value);
}

function emit(level, event, data = {}) {
  const payload = {
    ts: new Date().toISOString(),
    level,
    event,
    ...sanitizeLogData(data)
  };
  const line = JSON.stringify(payload);
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export function logInfo(event, data = {}) {
  emit("info", event, data);
}

export function logWarn(event, data = {}) {
  emit("warn", event, data);
}

export function logError(event, error, data = {}) {
  emit("error", event, {
    ...data,
    error: sanitizeLogData(error)
  });
}
