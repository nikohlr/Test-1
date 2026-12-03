import express from "express";
import fs from "fs";
import cors from "cors";
import path from "path";
import pinoHttp from "pino-http";
import { env, isOpenAiDemoMode, isWhatsAppDemoMode } from "./config/env";
import { logger } from "./lib/logger";
import { attachUser } from "./middleware/auth";
import { errorHandler } from "./middleware/errorHandler";
import { webhookRouter } from "./routes/webhooks";
import { healthRouter } from "./routes/health";
import { customersRouter } from "./routes/customers";
import { conversationsRouter } from "./routes/conversations";
import { templatesRouter } from "./routes/templates";
import { consentRouter } from "./routes/consent";
import { assistantRouter } from "./routes/assistant";
import { mediaRouter } from "./routes/media";
import { settingsRouter } from "./routes/settings";
import { agentsRouter } from "./routes/agents";
import { getAgentStore } from "./agents";
import { registerAllJobHandlers } from "./jobs/handlers";
import { startQueueWorker } from "./lib/queue";

const app = express();

app.use(cors({ origin: env.webBaseUrl, credentials: true }));
app.use(pinoHttp({ logger }));

// Capture the raw body for WhatsApp webhook signature verification while
// still parsing JSON for every other route.
app.use(
  express.json({
    verify: (req, _res, buf) => {
      (req as any).rawBody = buf;
    },
  })
);

app.use(attachUser);

app.use("/media", express.static(path.join(process.cwd(), "storage", "media")));

app.use("/webhooks", webhookRouter);
app.use("/api", healthRouter);
app.use("/api/customers", customersRouter);
app.use("/api/conversations", conversationsRouter);
app.use("/api/templates", templatesRouter);
app.use("/api/consent", consentRouter);
app.use("/api/assistant", assistantRouter);
app.use("/api/media", mediaRouter);
app.use("/api/settings", settingsRouter);
app.use("/api/agents", agentsRouter);

app.use(errorHandler);

// Built web app (production / service mode): static files plus SPA fallback for client routes.
if (env.webDistDir) {
  const dist = path.resolve(env.webDistDir);
  const indexHtml = path.join(dist, "index.html");
  if (!fs.existsSync(indexHtml)) {
    logger.error({ dist }, "WEB_DIST_DIR enthält keine index.html (erst 'npm run build --workspace web')");
  } else {
    if (env.agents.standalone) app.get("/", (_req, res) => res.redirect("/terminal"));
    app.use(express.static(dist, { index: false }));
    app.get(/^\/(?!api\/|media\/|webhooks\/).*/, (_req, res) => res.sendFile(indexHtml));
  }
}

registerAllJobHandlers();
getAgentStore();
// The job queue lives in PostgreSQL; without a database (terminal-only installation) it would only log errors.
if (process.env.DATABASE_URL) startQueueWorker();
else logger.warn("Keine DATABASE_URL: Job-Warteschlange ist aus (nur Agenten-Terminal)");

function listen(host?: string) {
  const onListening = () =>
    logger.info(
      { port: env.port, host: host ?? "*", whatsappDemoMode: isWhatsAppDemoMode(), openaiDemoMode: isOpenAiDemoMode() },
      `Broszeit Communication Hub server listening on ${host ?? "*"}:${env.port}`
    );
  const server = host ? app.listen(env.port, host, onListening) : app.listen(env.port, onListening);
  // An address that is not there yet (e.g. Tailscale still starting) must not take the others down.
  server.on("error", (err: NodeJS.ErrnoException) => {
    logger.error({ host, err: err.message }, "Adresse nicht verfügbar, neuer Versuch in 30 s");
    // Port taken on localhost (or all addresses): another instance runs, let the service watchdog decide.
    // On an extra address (e.g. Tailscale) keep serving localhost and try that address again later.
    if (err.code === "EADDRINUSE" && (!host || ["127.0.0.1", "::1", "localhost", "0.0.0.0", "::"].includes(host))) process.exit(1);
    setTimeout(() => listen(host), 30_000).unref();
  });
}

if (env.listenHosts.length) env.listenHosts.forEach((h) => listen(h));
else listen();
if (isWhatsAppDemoMode()) logger.warn("WhatsApp läuft im DEMO-MODUS (keine echten Zugangsdaten hinterlegt)");
if (isOpenAiDemoMode()) logger.warn("OpenAI läuft im DEMO-MODUS (kein API-Schlüssel hinterlegt)");
