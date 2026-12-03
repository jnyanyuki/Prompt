import crypto from "node:crypto";
import rateLimit from "express-rate-limit";

function timingSafeMatch(expected, actual) {
  if (typeof expected !== "string" || typeof actual !== "string") return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) {
    // Still perform constant-time work against a equal-length buffer before returning false
    crypto.timingSafeEqual(a, a);
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

/**
 * Verify callback shared token (?token=... or x-callback-token) and optional source IP allowlist.
 */
export function verifyCallbackAuth(config) {
  return (req, res, next) => {
    if (Array.isArray(config.callbackIpAllowlist) && config.callbackIpAllowlist.length > 0) {
      const clientIp = String(req.ip || "").replace(/^::ffff:/, "");
      if (!config.callbackIpAllowlist.includes(clientIp)) {
        return res.status(403).json({ ResultCode: 1, ResultDesc: "Forbidden callback source IP" });
      }
    }

    if (config.callbackAuthToken) {
      const provided =
        typeof req.query?.token === "string"
          ? req.query.token
          : req.header("x-callback-token") || "";

      if (!timingSafeMatch(config.callbackAuthToken, provided)) {
        return res.status(401).json({ ResultCode: 1, ResultDesc: "Unauthorized callback" });
      }
    }

    return next();
  };
}

/**
 * Verify Bearer CRON_SECRET authorization header for scheduled tasks; fails closed when unset.
 */
export function verifyCronAuth(config) {
  return (req, res, next) => {
    const secret = String(config?.cronSecret || "").trim();
    if (!secret) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const authHeader = String(req.header("authorization") || "");
    if (!timingSafeMatch(`Bearer ${secret}`, authHeader)) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    return next();
  };
}

/**
 * Rate limiter protecting STK Push initiation from prompt flooding.
 */
export function createStkRateLimiter(config) {
  return rateLimit({
    windowMs: 60 * 1000,
    max: config.rateLimitMax || 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: "Too many payment prompts. Please wait a moment and try again."
    }
  });
}

/**
 * Rate limiter protecting authentication endpoints from brute-force attempts.
 */
export function createAuthRateLimiter(config) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    max: config.authRateLimitMax || 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: "Too many authentication attempts. Please try again later."
    }
  });
}
