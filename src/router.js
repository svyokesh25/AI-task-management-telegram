import { TIME_ZONE } from "./config.js";
import { handleDashboardApi } from "./dashboard/api.js";
import { pingDatabase } from "./database/db.js";
import { handleTelegramWebhook } from "./telegram/webhook.js";
import { logError } from "./utils/logging.js";
import { getCurrentIST } from "./utils/timezone.js";

export async function routeRequest(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (request.method === "GET" && path === "/") {
    return Response.json({
      status: "online",
      service: "Personal AI Assistant",
      timezone: TIME_ZONE,
      now_ist: getCurrentIST(),
      dashboard: `${url.origin}/dashboard/`
    });
  }

  if (request.method === "GET" && path === "/health") {
    try {
      const dbOk = await pingDatabase(env.DB);
      return Response.json(
        {
          status: dbOk ? "healthy" : "degraded",
          database: dbOk ? "ok" : "error",
          timezone: TIME_ZONE,
          configured: {
            gemini: Boolean(env.GEMINI_API_KEY),
            telegram: Boolean(env.TELEGRAM_BOT_TOKEN),
            webhook_secret: Boolean(env.TELEGRAM_WEBHOOK_SECRET)
          },
          timestamp: new Date().toISOString()
        },
        { status: dbOk ? 200 : 503 }
      );
    } catch (error) {
      logError("health.check_failed", error);
      return Response.json(
        {
          status: "unhealthy",
          database: "error",
          timestamp: new Date().toISOString()
        },
        { status: 503 }
      );
    }
  }

  if (request.method === "POST" && (path === "/telegram" || path.startsWith("/telegram/"))) {
    const pathSecret = path.startsWith("/telegram/")
      ? path.slice("/telegram/".length)
      : null;
    try {
      return await handleTelegramWebhook(request, env, ctx, pathSecret);
    } catch (error) {
      logError("router.webhook_unhandled", error);
      return new Response("Internal error", { status: 500 });
    }
  }

  if (path.startsWith("/api/")) {
    try {
      return await handleDashboardApi(request, env);
    } catch (error) {
      logError("router.api_unhandled", error, { path });
      return Response.json({ error: "Internal server error" }, { status: 500 });
    }
  }

  // Serve static dashboard assets if ASSETS binding is available
  if (env.ASSETS && (path === "/dashboard" || path.startsWith("/dashboard/"))) {
    if (path === "/dashboard") {
      return Response.redirect(`${url.origin}/dashboard/${url.search}`, 302);
    }
    return env.ASSETS.fetch(request);
  }

  if (env.ASSETS && (path === "/favicon.ico" || path.startsWith("/assets/"))) {
    return env.ASSETS.fetch(request);
  }

  return new Response("Not found", { status: 404 });
}
