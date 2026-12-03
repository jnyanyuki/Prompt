import { loadConfig } from "./config.js";
import { createRepository } from "./db.js";
import { createGateway } from "./daraja.js";
import { createApp } from "./app.js";
import { bootstrapAdminFromEnv } from "./auth.js";
import { reconcileStalePending } from "./reconcile.js";

const config = loadConfig();
const repo = createRepository(config);
const gateway = createGateway(config);
const app = createApp({ config, repo, gateway });

let reconcileTimer = null;

await repo.init();

const adminSeed = await bootstrapAdminFromEnv({ config, repo });
if (adminSeed.action === "created") {
  console.log(`Seeded admin account: ${adminSeed.user.email}`);
} else if (adminSeed.action === "promoted") {
  console.log(`Ensured active admin role for: ${adminSeed.user.email}`);
}

const server = app.listen(config.port, () => {
  console.log(
    `STK Push Payment Console running on http://localhost:${config.port} [provider=${config.paymentProvider}, db=${repo.dialect}]`
  );
  if (config.paymentProvider !== "mock" && config.reconcileIntervalMs > 0) {
    reconcileTimer = setInterval(
      () => reconcileStalePending({ repo, gateway, config }),
      config.reconcileIntervalMs
    );
    reconcileTimer.unref();
  }
});

function shutdown(signal) {
  console.log(`\nReceived ${signal}, shutting down gracefully...`);
  if (reconcileTimer) clearInterval(reconcileTimer);
  server.close(async () => {
    await repo.close();
    process.exit(0);
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
