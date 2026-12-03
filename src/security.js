import crypto from "node:crypto";
import rateLimit from "express-rate-limit";
import { logEvent } from "./logger.js";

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
 * Distributed express-rate-limit store backed by Upstash Redis REST API, with silent
 * in-memory fallback when Upstash is unavailable.
 */
export class UpstashRateLimitStore {
  constructor({ url, token, prefix = "rl:", fetchImpl = globalThis.fetch }) {
    this.url = String(url || "").replace(/\/+$/, "");
    this.token = String(token || "");
    this.prefix = prefix;
    this.fetchImpl = fetchImpl;
    this.windowMs = 60_000;
    this.fallbackHits = new Map();
  }

  init(options) {
    this.windowMs = Number(options?.windowMs || 60_000);
  }

  _prefixedKey(key) {
    return `${this.prefix}${key}`;
  }

  _incrementFallback(key) {
    const now = Date.now();
    const existing = this.fallbackHits.get(key);
    if (!existing || existing.resetMs <= now) {
      const entry = { totalHits: 1, resetMs: now + this.windowMs };
      this.fallbackHits.set(key, entry);
      return { totalHits: entry.totalHits, resetTime: new Date(entry.resetMs) };
    }
    existing.totalHits += 1;
    return { totalHits: existing.totalHits, resetTime: new Date(existing.resetMs) };
  }

  async _pipeline(commands) {
    const res = await this.fetchImpl(`${this.url}/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(commands),
      signal: AbortSignal.timeout(2500)
    });
    if (!res.ok) {
      throw new Error(`Upstash REST returned ${res.status}`);
    }
    return res.json();
  }

  async increment(key) {
    const prefixed = this._prefixedKey(key);
    try {
      const results = await this._pipeline([
        ["INCR", prefixed],
        ["PTTL", prefixed]
      ]);
      const totalHits = Number(results?.[0]?.result || 1);
      let ttlMs = Number(results?.[1]?.result ?? -1);
      if (ttlMs <= 0) {
        await this._pipeline([["PEXPIRE", prefixed, String(this.windowMs)]]);
        ttlMs = this.windowMs;
      }
      return {
        totalHits,
        resetTime: new Date(Date.now() + ttlMs)
      };
    } catch {
      return this._incrementFallback(key);
    }
  }

  async decrement(key) {
    const prefixed = this._prefixedKey(key);
    try {
      await this._pipeline([["DECR", prefixed]]);
    } catch {
      const existing = this.fallbackHits.get(key);
      if (existing && existing.totalHits > 0) existing.totalHits -= 1;
    }
  }

  async resetKey(key) {
    const prefixed = this._prefixedKey(key);
    this.fallbackHits.delete(key);
    try {
      await this._pipeline([["DEL", prefixed]]);
    } catch {
      // Ignore cleanup errors
    }
  }
}

function buildOptionalStore(config, prefix) {
  if (config?.upstashRedisRestUrl && config?.upstashRedisRestToken) {
    return new UpstashRateLimitStore({
      url: config.upstashRedisRestUrl,
      token: config.upstashRedisRestToken,
      prefix
    });
  }
  return undefined;
}

/**
 * Verify callback shared token (?token=... or x-callback-token) and optional source IP allowlist.
 */
export function verifyCallbackAuth(config, alertDispatcher = null) {
  return (req, res, next) => {
    const clientIp = String(req.ip || "").replace(/^::ffff:/, "");

    if (Array.isArray(config.callbackIpAllowlist) && config.callbackIpAllowlist.length > 0) {
      if (!config.callbackIpAllowlist.includes(clientIp)) {
        logEvent("warn", "callback_auth_failed", {
          request_id: req.requestId || null,
          ip: clientIp,
          reason: "ip_not_allowlisted"
        });
        void alertDispatcher?.recordCallbackAuthFailure(clientIp);
        return res.status(403).json({ ResultCode: 1, ResultDesc: "Forbidden callback source IP" });
      }
    }

    if (config.callbackAuthToken) {
      const provided =
        typeof req.query?.token === "string"
          ? req.query.token
          : req.header("x-callback-token") || "";

      if (!timingSafeMatch(config.callbackAuthToken, provided)) {
        logEvent("warn", "callback_auth_failed", {
          request_id: req.requestId || null,
          ip: clientIp,
          reason: "invalid_token"
        });
        void alertDispatcher?.recordCallbackAuthFailure(clientIp);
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
    store: buildOptionalStore(config, "rl:stk:"),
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
    store: buildOptionalStore(config, "rl:auth:"),
    message: {
      error: "Too many authentication attempts. Please try again later."
    }
  });
}
