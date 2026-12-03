import crypto from "node:crypto";

/**
 * Attach or propagate a correlation request ID (`X-Request-Id`).
 */
export function requestIdMiddleware(req, res, next) {
  const incoming = String(req.header("x-request-id") || "").trim();
  const requestId = incoming && incoming.length <= 64 ? incoming : crypto.randomUUID();
  req.requestId = requestId;
  res.setHeader("X-Request-Id", requestId);
  return next();
}

/**
 * Emit single-line structured JSON logs without leaking credentials.
 */
export function logEvent(level, event, fields = {}) {
  const payload = {
    ts: new Date().toISOString(),
    level,
    event,
    ...fields
  };
  const line = JSON.stringify(payload);
  if (level === "error") {
    console.error(line);
  } else {
    console.log(line);
  }
}

/**
 * Sliding-window operational alert dispatcher for 1037 timeouts and callback auth failures.
 */
export function createAlertDispatcher(config, fetchImpl = globalThis.fetch) {
  const WINDOW_MS = 5 * 60_000;
  const THRESHOLD = 3;
  const COOLDOWN_MS = 5 * 60_000;

  const eventsByKind = new Map([
    ["timeout_1037", []],
    ["callback_auth_failed", []]
  ]);
  const lastAlertAt = new Map();

  function pruneAndCount(kind, now) {
    const arr = (eventsByKind.get(kind) || []).filter((ts) => now - ts <= WINDOW_MS);
    arr.push(now);
    eventsByKind.set(kind, arr);
    return arr.length;
  }

  async function dispatch(kind, details) {
    const now = Date.now();
    const count = pruneAndCount(kind, now);
    if (count < THRESHOLD) return false;

    const prevAlert = lastAlertAt.get(kind) || 0;
    if (now - prevAlert < COOLDOWN_MS) return false;
    lastAlertAt.set(kind, now);

    const payload = {
      type: kind,
      count_in_5m: count,
      timestamp: new Date(now).toISOString(),
      ...details
    };

    logEvent("warn", `alert_${kind}`, payload);

    if (config?.alertWebhookUrl && typeof fetchImpl === "function") {
      try {
        await fetchImpl(config.alertWebhookUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(5000)
        });
      } catch (err) {
        logEvent("error", "alert_webhook_failed", {
          type: kind,
          message: err?.message || "Webhook dispatch failed"
        });
      }
    }

    return true;
  }

  return {
    recordTimeout1037(tx) {
      return dispatch("timeout_1037", {
        transaction_id: tx?.id || null,
        phone_last4: tx?.phone_number ? String(tx.phone_number).slice(-4) : null
      });
    },
    recordCallbackAuthFailure(ip) {
      return dispatch("callback_auth_failed", {
        source_ip: ip || null
      });
    }
  };
}
