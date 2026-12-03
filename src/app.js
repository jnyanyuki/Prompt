import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import helmet from "helmet";
import { createPaymentsRouter } from "./routes/payments.js";
import { createAuthRouter, createProfileRouter } from "./routes/auth.js";
import { createAdminRouter } from "./routes/admin.js";
import { verifyCronAuth } from "./security.js";
import { reconcileStalePending } from "./reconcile.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "..", "public");

/**
 * Create the configured Express application without binding to a network port.
 */
export function createApp({ config, repo, gateway }) {
  const app = express();
  app.set("trust proxy", 1);

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'"],
          imgSrc: ["'self'", "data:"],
          connectSrc: ["'self'"]
        }
      }
    })
  );

  app.use(express.json({ limit: "64kb" }));

  app.get("/api/health", async (_req, res) => {
    try {
      await repo.ping();
      return res.status(200).json({
        ok: true,
        provider: config.paymentProvider,
        db: repo.dialect
      });
    } catch (err) {
      console.error("Health check database failure:", err?.message || err);
      return res.status(503).json({ ok: false, error: "Database unavailable" });
    }
  });

  app.get("/api/config", (_req, res) => {
    const environment =
      config.paymentProvider === "mock"
        ? "mock"
        : config.paymentProvider === "daraja" && config.mpesaMode !== "production"
          ? "sandbox"
          : "live";

    res.status(200).json({
      environment,
      currency: "KES",
      simulatorEnabled: config.paymentProvider === "mock",
      statusCheckEnabled: config.paymentProvider !== "mock"
    });
  });

  app.use("/api/auth", createAuthRouter({ config, repo }));
  app.use("/api/profile", createProfileRouter({ config, repo }));
  app.use("/api/admin", createAdminRouter({ repo }));
  app.use("/api/payments", createPaymentsRouter({ config, repo, gateway }));

  app.post("/api/internal/reconcile", verifyCronAuth(config), async (_req, res, next) => {
    try {
      if (config.paymentProvider === "mock") {
        return res.status(200).json({ ok: true, skipped: true, reason: "mock provider" });
      }
      const summary = await reconcileStalePending({ repo, gateway });
      return res.status(200).json({ ok: true, ...summary });
    } catch (err) {
      return next(err);
    }
  });

  app.use(express.static(PUBLIC_DIR));

  app.get(["/admin", "/admin/"], (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, "index.html"));
  });

  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "API route not found" });
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    console.error("Unhandled request error:", err?.message || err);
    if (err?.type === "entity.parse.failed") {
      return res.status(400).json({ error: "Invalid JSON payload" });
    }
    return res.status(500).json({ error: "Internal server error" });
  });

  return app;
}
