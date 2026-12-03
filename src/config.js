import "dotenv/config";

const VALID_PROVIDERS = new Set(["printpay", "mock", "daraja"]);
const VALID_MPESA_MODES = new Set(["mock", "sandbox", "production"]);

/**
 * Load and validate runtime configuration from environment variables and optional overrides.
 */
export function loadConfig(overrides = {}) {
  const env = { ...process.env, ...overrides };

  const printpayApiKey = String(env.PRINTPAY_API_KEY || "").trim();
  const printpayBaseUrl = String(env.PRINTPAY_BASE_URL || "https://printpay.site/api")
    .trim()
    .replace(/\/+$/, "");

  const rawProvider = String(
    env.PAYMENT_PROVIDER || (printpayApiKey ? "printpay" : "mock")
  )
    .trim()
    .toLowerCase();

  if (!VALID_PROVIDERS.has(rawProvider)) {
    throw new Error(
      `Invalid PAYMENT_PROVIDER "${rawProvider}". Expected one of: printpay, mock, daraja.`
    );
  }

  const mpesaMode = String(env.MPESA_MODE || (rawProvider === "mock" ? "mock" : "sandbox"))
    .trim()
    .toLowerCase();

  if (!VALID_MPESA_MODES.has(mpesaMode)) {
    throw new Error(`Invalid MPESA_MODE "${mpesaMode}". Expected one of: mock, sandbox, production.`);
  }

  const mpesaBaseUrl =
    mpesaMode === "production"
      ? "https://api.safaricom.co.ke"
      : "https://sandbox.safaricom.co.ke";

  const allowlistRaw = String(env.CALLBACK_IP_ALLOWLIST || "").trim();
  const callbackIpAllowlist = allowlistRaw
    ? allowlistRaw.split(",").map((ip) => ip.trim()).filter(Boolean)
    : [];

  const config = {
    port: Number(env.PORT || 3000),
    databaseUrl: String(env.DATABASE_URL || "").trim(),
    databaseUrlPooled: String(env.DATABASE_URL_POOLED || "").trim(),
    dbPath: String(env.DB_PATH || "./data/payments.db").trim(),
    paymentProvider: rawProvider,
    printpayApiKey,
    printpayBaseUrl,
    mpesaMode,
    mpesaBaseUrl,
    consumerKey: String(env.MPESA_CONSUMER_KEY || "").trim(),
    consumerSecret: String(env.MPESA_CONSUMER_SECRET || "").trim(),
    shortcode: String(env.MPESA_SHORTCODE || "174379").trim(),
    passkey: String(env.MPESA_PASSKEY || "").trim(),
    transactionType: String(env.MPESA_TRANSACTION_TYPE || "CustomerPayBillOnline").trim(),
    callbackUrl: String(env.MPESA_CALLBACK_URL || "").trim(),
    callbackAuthToken: String(env.CALLBACK_AUTH_TOKEN ?? "dev-callback-secret").trim(),
    callbackIpAllowlist,
    rateLimitMax: Number(env.STK_RATE_LIMIT_MAX || 30),
    reconcileIntervalMs: Number(env.RECONCILE_INTERVAL_MS || 120000),
    profileEncryptionKey: String(env.PROFILE_ENCRYPTION_KEY || "").trim(),
    authRateLimitMax: Number(env.AUTH_RATE_LIMIT_MAX || 30),
    sessionTtlMs: Number(env.SESSION_TTL_MS || 7 * 24 * 60 * 60 * 1000),
    adminEmail: String(env.ADMIN_EMAIL || "").trim().toLowerCase(),
    adminPassword: String(env.ADMIN_PASSWORD || ""),
    adminName: String(env.ADMIN_NAME || "Platform Administrator").trim() || "Platform Administrator",
    cronSecret: String(env.CRON_SECRET || "").trim(),
    pgPoolMax: Number(env.PG_POOL_MAX || (env.VERCEL ? 5 : 10)),
    skipStartupMigrations: String(env.SKIP_STARTUP_MIGRATIONS || "").trim().toLowerCase() === "true",
    upstashRedisRestUrl: String(env.UPSTASH_REDIS_REST_URL || "").trim().replace(/\/+$/, ""),
    upstashRedisRestToken: String(env.UPSTASH_REDIS_REST_TOKEN || "").trim(),
    alertWebhookUrl: String(env.ALERT_WEBHOOK_URL || "").trim()
  };

  if (config.paymentProvider === "printpay" && !config.printpayApiKey) {
    throw new Error("Missing required PRINTPAY_API_KEY when PAYMENT_PROVIDER=printpay.");
  }

  if (config.paymentProvider === "daraja") {
    if (mpesaMode === "sandbox" || mpesaMode === "production") {
      const missing = [];
      if (!config.consumerKey) missing.push("MPESA_CONSUMER_KEY");
      if (!config.consumerSecret) missing.push("MPESA_CONSUMER_SECRET");
      if (!config.shortcode) missing.push("MPESA_SHORTCODE");
      if (!config.passkey) missing.push("MPESA_PASSKEY");
      if (!config.callbackUrl) missing.push("MPESA_CALLBACK_URL");

      if (missing.length > 0) {
        throw new Error(
          `Missing required Daraja configuration for ${mpesaMode} mode: ${missing.join(", ")}`
        );
      }
    }

    if (mpesaMode === "production") {
      if (!config.callbackAuthToken || config.callbackAuthToken === "dev-callback-secret") {
        throw new Error(
          "CALLBACK_AUTH_TOKEN must be set to a strong non-default secret in production mode."
        );
      }
    }
  }

  return config;
}
