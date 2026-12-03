import "dotenv/config";
import { loadConfig } from "../src/config.js";
import { createRepository } from "../src/db.js";
import { bootstrapAdminFromEnv } from "../src/auth.js";
import { logEvent } from "../src/logger.js";

const config = loadConfig();
const repo = createRepository(config);

try {
  await repo.init();
  const adminResult = await bootstrapAdminFromEnv({ config, repo });
  logEvent("info", "db_migrate_complete", {
    dialect: repo.dialect,
    admin_action: adminResult.action
  });
} finally {
  await repo.close();
}
