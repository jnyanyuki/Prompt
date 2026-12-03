import { loadConfig } from "./config.js";
import { createRepository } from "./db.js";
import { createGateway } from "./daraja.js";
import { createApp } from "./app.js";
import { bootstrapAdminFromEnv } from "./auth.js";

let runtimePromise = null;
let sigtermRegistered = false;

/**
 * Lazily initialize and cache the application runtime for serverless invocations.
 */
export function getRuntime() {
  if (!runtimePromise) {
    runtimePromise = (async () => {
      const config = loadConfig();
      const repo = createRepository(config);
      const gateway = createGateway(config);

      if (!config.skipStartupMigrations) {
        await repo.init();
        await bootstrapAdminFromEnv({ config, repo });
      }

      const app = createApp({ config, repo, gateway });

      if (!sigtermRegistered) {
        sigtermRegistered = true;
        process.once("SIGTERM", async () => {
          try {
            await repo.close();
          } catch {
            // Ignore shutdown errors on serverless scale-down
          }
        });
      }

      return { config, repo, gateway, app };
    })().catch((err) => {
      runtimePromise = null;
      throw err;
    });
  }
  return runtimePromise;
}

/**
 * Reset the cached runtime promise (intended for isolated test cleanup).
 */
export async function resetRuntimeForTests() {
  const current = runtimePromise;
  runtimePromise = null;
  if (current) {
    try {
      const { repo } = await current;
      await repo.close();
    } catch {
      // Ignore cleanup errors if initialization failed
    }
  }
}
