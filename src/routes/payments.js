import crypto from "node:crypto";
import express from "express";
import {
  escapeCsvCell,
  normalizePhone,
  parseDateRangeQuery,
  resolveTransactionStatus,
  validateAmount
} from "../validation.js";
import { createStkRateLimiter, verifyCallbackAuth } from "../security.js";
import { createRequireAuth, decryptSecret } from "../auth.js";
import { resolveOwnerGatewayKey } from "../reconcile.js";

const INITIAL_STATUS_CHECK_GRACE_MS = 5000;
const STATUS_CHECK_THROTTLE_MS = 3000;
const ACTIVE_PENDING_WINDOW_MS = 60_000;
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const SIMULATE_OUTCOMES = new Map([
  ["SUCCESS", { resultCode: 0, resultDesc: "The service request is processed successfully." }],
  ["CANCELLED", { resultCode: 1032, resultDesc: "Request cancelled by user." }],
  ["TIMED_OUT", { resultCode: 1037, resultDesc: "DS timeout user cannot be reached." }],
  ["FAILED", { resultCode: 2001, resultDesc: "The initiator information is invalid." }]
]);

function buildMockReceiptCode() {
  return `SLX${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
}

/**
 * Create Express router for STK Push initiation, callbacks, polling, status checks, listing, and CSV export.
 */
export function createPaymentsRouter({
  config,
  repo,
  gateway,
  eventBus = null,
  alertDispatcher = null
}) {
  const router = express.Router();
  const stkLimiter = createStkRateLimiter(config);
  const callbackAuth = verifyCallbackAuth(config, alertDispatcher);
  const requireAuth = createRequireAuth(repo);
  const lastStatusCheckAt = new Map();

  function notifyTxUpdate(tx) {
    if (!tx) return;
    eventBus?.publishTransactionUpdate(tx);
    if (
      tx.status === "TIMED_OUT" &&
      (String(tx.result_code || "") === "1037" || /1037/.test(tx.result_desc || ""))
    ) {
      void alertDispatcher?.recordTimeout1037(tx);
    }
  }

  async function syncTransactionStatus(tx, { force = false } = {}) {
    const needsSync =
      tx &&
      tx.checkout_request_id &&
      (tx.status === "PENDING" || (tx.status === "SUCCESS" && !tx.mpesa_receipt_number));

    if (!needsSync || config.paymentProvider === "mock") {
      return tx;
    }

    if (!force && tx.status === "PENDING") {
      const ageMs = Date.now() - new Date(tx.created_at).getTime();
      if (Number.isFinite(ageMs) && ageMs < INITIAL_STATUS_CHECK_GRACE_MS) {
        return tx;
      }
    }

    const now = Date.now();
    const lastAt = lastStatusCheckAt.get(tx.id) || 0;
    if (!force && now - lastAt < STATUS_CHECK_THROTTLE_MS) {
      return tx;
    }
    lastStatusCheckAt.set(tx.id, now);

    try {
      const apiKeyOverride = await resolveOwnerGatewayKey({
        repo,
        config,
        userId: tx.user_id
      });
      const statusRes = await gateway.queryStkStatus(tx.checkout_request_id, { apiKeyOverride });
      if (!statusRes || !statusRes.status || statusRes.status === "PENDING") {
        return tx;
      }

      if (tx.status === "SUCCESS" && !statusRes.receiptNumber) {
        return tx;
      }

      let nextStatus = statusRes.status;
      let resultDesc = statusRes.resultDesc;
      let receiptNumber = statusRes.receiptNumber || null;

      if (
        tx.status === "PENDING" &&
        nextStatus === "SUCCESS" &&
        Number.isFinite(statusRes.amountPaid) &&
        Math.abs(statusRes.amountPaid - tx.amount) >= 0.01
      ) {
        nextStatus = "FAILED";
        resultDesc = "Amount mismatch detected during status check";
        receiptNumber = null;
      }

      const reconciled = await repo.applyReconciliationAtomic({
        id: tx.id,
        nextStatus,
        resultCode: statusRes.resultCode,
        resultDesc,
        receiptNumber
      });
      if (reconciled.transaction?.mpesa_receipt_number || reconciled.transaction?.status !== "SUCCESS") {
        lastStatusCheckAt.delete(tx.id);
      }
      if (reconciled?.updated && reconciled.transaction) {
        notifyTxUpdate(reconciled.transaction);
      }
      return reconciled.transaction || tx;
    } catch (err) {
      console.error(`Status check failed for ${tx.id}:`, err?.message || err);
      return tx;
    }
  }

  router.post("/stk-push", requireAuth, stkLimiter, async (req, res, next) => {
    try {
      const phoneNumber = normalizePhone(req.body?.phone_number);
      const amount = validateAmount(req.body?.amount);

      if (!phoneNumber) {
        return res.status(400).json({
          error: "Enter a valid Kenyan mobile money number (e.g. 0712345678 or 254712345678)."
        });
      }
      if (!amount) {
        return res.status(400).json({
          error: "Amount must be a whole number between 1 and 250,000 KES."
        });
      }

      const slotLabelRaw = typeof req.body?.slot_label === "string" ? req.body.slot_label.trim() : "";
      const slotLabel = slotLabelRaw ? slotLabelRaw.slice(0, 24) : null;
      const refRaw = typeof req.body?.reference === "string" ? req.body.reference.trim() : "";
      const reference = refRaw ? refRaw.slice(0, 48) : null;
      const accountRefRaw =
        typeof req.body?.account_reference === "string" ? req.body.account_reference.trim() : "";
      const accountReference = accountRefRaw ? accountRefRaw.slice(0, 12) : "Payment";

      const rawAttemptGroupId =
        typeof req.body?.attempt_group_id === "string" ? req.body.attempt_group_id.trim() : "";
      const attemptGroupId = UUID_REGEX.test(rawAttemptGroupId) ? rawAttemptGroupId : null;
      const rawAttemptNum = Number(req.body?.attempt_number);
      const attemptNumber =
        Number.isInteger(rawAttemptNum) && rawAttemptNum >= 1 && rawAttemptNum <= 10
          ? rawAttemptNum
          : 1;

      const rawIdemKey = req.header("Idempotency-Key");
      const idempotencyKey =
        typeof rawIdemKey === "string" && rawIdemKey.trim()
          ? rawIdemKey.trim().slice(0, 128)
          : null;

      if (idempotencyKey) {
        const existing = await repo.findByIdempotencyKey(idempotencyKey);
        if (existing) {
          if (existing.user_id && existing.user_id !== req.user.id) {
            return res.status(409).json({ error: "Idempotency key is already in use." });
          }
          return res.status(200).json({
            transaction_id: existing.id,
            status: existing.status,
            checkout_request_id: existing.checkout_request_id,
            merchant_request_id: existing.merchant_request_id,
            phone_number: existing.phone_number,
            amount: existing.amount,
            slot_label: existing.slot_label,
            reference: existing.reference || null,
            attempt_group_id: existing.attempt_group_id,
            attempt_number: existing.attempt_number,
            deduplicated: true
          });
        }
      }

      if (attemptGroupId) {
        const succeeded = await repo.findSucceededInAttemptGroup(attemptGroupId, req.user.id);
        if (succeeded) {
          return res.status(409).json({
            error: "A prior attempt for this payment already succeeded.",
            transaction_id: succeeded.id,
            status: "SUCCESS",
            mpesa_receipt_number: succeeded.mpesa_receipt_number
          });
        }
      }

      const activeSinceIso = new Date(Date.now() - ACTIVE_PENDING_WINDOW_MS).toISOString();
      const activePending = await repo.findActivePendingByPhone(phoneNumber, activeSinceIso);
      if (activePending) {
        return res.status(409).json({
          error:
            "A payment prompt is already pending for this phone number. Wait for it to finish before sending another.",
          active_transaction_id: activePending.id
        });
      }

      const userRecord = await repo.findUserById(req.user.id);
      const apiKeyOverride = userRecord?.gateway_api_key_enc
        ? decryptSecret(config, userRecord.gateway_api_key_enc)
        : null;

      const gatewayRes = await gateway.initiateStkPush({
        phoneNumber,
        amount,
        accountReference,
        transactionDesc: slotLabel ? `STK Prompt (${slotLabel})` : "STK Push Payment",
        apiKeyOverride
      });

      const txId = crypto.randomUUID();
      const resolvedGroupId = attemptGroupId || txId;
      if (!gatewayRes.ok) {
        const failedTx = await repo.createTransaction({
          id: txId,
          user_id: req.user.id,
          idempotency_key: idempotencyKey,
          attempt_group_id: resolvedGroupId,
          attempt_number: attemptNumber,
          slot_label: slotLabel,
          reference,
          phone_number: phoneNumber,
          amount,
          status: "FAILED",
          merchant_request_id: gatewayRes.merchantRequestId,
          checkout_request_id: gatewayRes.checkoutRequestId,
          result_code: gatewayRes.responseCode,
          result_desc: gatewayRes.responseDescription
        });
        return res.status(400).json({
          error: gatewayRes.responseDescription || "Gateway rejected STK Push request.",
          transaction_id: failedTx.id,
          status: failedTx.status,
          reference: failedTx.reference || null,
          attempt_group_id: failedTx.attempt_group_id,
          attempt_number: failedTx.attempt_number
        });
      }

      const pendingTx = await repo.createTransaction({
        id: txId,
        user_id: req.user.id,
        idempotency_key: idempotencyKey,
        attempt_group_id: resolvedGroupId,
        attempt_number: attemptNumber,
        slot_label: slotLabel,
        reference,
        phone_number: phoneNumber,
        amount,
        status: "PENDING",
        merchant_request_id: gatewayRes.merchantRequestId,
        checkout_request_id: gatewayRes.checkoutRequestId,
        result_code: gatewayRes.responseCode,
        result_desc: gatewayRes.responseDescription
      });

      return res.status(201).json({
        transaction_id: pendingTx.id,
        status: pendingTx.status,
        checkout_request_id: pendingTx.checkout_request_id,
        merchant_request_id: pendingTx.merchant_request_id,
        phone_number: pendingTx.phone_number,
        amount: pendingTx.amount,
        slot_label: pendingTx.slot_label,
        reference: pendingTx.reference || null,
        attempt_group_id: pendingTx.attempt_group_id,
        attempt_number: pendingTx.attempt_number
      });
    } catch (err) {
      return next(err);
    }
  });

  router.post("/callback", callbackAuth, async (req, res, next) => {
    try {
      const parsed = gateway.extractCallbackFields(req.body);
      if (!parsed || !parsed.checkoutRequestId) {
        return res.status(200).json({
          status: "ok",
          ResultCode: 0,
          ResultDesc: "Ignored malformed payload"
        });
      }

      const nextStatus = resolveTransactionStatus({
        resultCode: parsed.resultCode,
        statusHint: parsed.statusHint
      });

      if (!nextStatus || nextStatus === "PENDING") {
        return res.status(200).json({
          status: "ok",
          ResultCode: 0,
          ResultDesc: "Ignored non-terminal callback"
        });
      }

      const rawPayload = JSON.stringify(req.body);
      const payloadHash = crypto.createHash("sha256").update(rawPayload).digest("hex");
      const sourceIp = String(req.ip || "").replace(/^::ffff:/, "");

      const result = await repo.applyCallbackAtomic({
        checkoutRequestId: parsed.checkoutRequestId,
        payloadHash,
        sourceIp,
        rawPayload,
        nextStatus,
        resultCode: parsed.resultCode || (nextStatus === "SUCCESS" ? "0" : ""),
        resultDesc: parsed.resultDesc,
        receiptNumber: parsed.receiptNumber
      });

      if (!result.duplicate && result.transaction) {
        notifyTxUpdate(result.transaction);
      }

      return res.status(200).json({
        status: "ok",
        ResultCode: 0,
        ResultDesc: result.duplicate ? "Duplicate callback ignored" : "Accepted"
      });
    } catch (err) {
      return next(err);
    }
  });

  router.post("/:id/check-status", requireAuth, async (req, res, next) => {
    try {
      const tx = await repo.findById(req.params.id, req.user.id);
      if (!tx) {
        return res.status(404).json({ error: "Transaction not found" });
      }
      const updatedTx = await syncTransactionStatus(tx, { force: true });
      return res.status(200).json({ transaction: updatedTx });
    } catch (err) {
      return next(err);
    }
  });

  router.post("/:id/simulate", requireAuth, async (req, res, next) => {
    try {
      if (config.paymentProvider !== "mock") {
        return res.status(403).json({ error: "Simulation is only available in mock mode." });
      }

      const tx = await repo.findById(req.params.id, req.user.id);
      if (!tx) {
        return res.status(404).json({ error: "Transaction not found" });
      }

      const outcomeKey = String(req.body?.outcome || "SUCCESS").toUpperCase();
      const spec = SIMULATE_OUTCOMES.get(outcomeKey);
      if (!spec) {
        return res.status(400).json({
          error: "Invalid outcome. Use SUCCESS, CANCELLED, TIMED_OUT, or FAILED."
        });
      }

      const items = [
        { Name: "Amount", Value: tx.amount },
        { Name: "PhoneNumber", Value: Number(tx.phone_number) }
      ];
      if (outcomeKey === "SUCCESS") {
        items.push({ Name: "MpesaReceiptNumber", Value: buildMockReceiptCode() });
      }

      const callbackBody = {
        Body: {
          stkCallback: {
            MerchantRequestID: tx.merchant_request_id || `MOCK-MR-${tx.id.slice(0, 8)}`,
            CheckoutRequestID: tx.checkout_request_id,
            ResultCode: spec.resultCode,
            ResultDesc: spec.resultDesc,
            CallbackMetadata: { Item: items }
          }
        }
      };

      const parsed = gateway.extractCallbackFields(callbackBody);
      const rawPayload = JSON.stringify(callbackBody);
      const payloadHash = crypto.createHash("sha256").update(rawPayload).digest("hex");

      const result = await repo.applyCallbackAtomic({
        checkoutRequestId: parsed.checkoutRequestId,
        payloadHash,
        sourceIp: "127.0.0.1",
        rawPayload,
        nextStatus: resolveTransactionStatus({
          resultCode: parsed.resultCode,
          statusHint: parsed.statusHint
        }),
        resultCode: parsed.resultCode,
        resultDesc: parsed.resultDesc,
        receiptNumber: parsed.receiptNumber
      });

      if (!result.duplicate && result.transaction) {
        notifyTxUpdate(result.transaction);
      }

      return res.status(200).json({
        outcome: result.outcome,
        transaction: result.transaction
      });
    } catch (err) {
      return next(err);
    }
  });

  router.get("/export", requireAuth, async (req, res, next) => {
    try {
      const status = typeof req.query.status === "string" ? req.query.status : "ALL";
      const q = typeof req.query.q === "string" ? req.query.q : "";
      const { from, to } = parseDateRangeQuery(req.query);
      const rows = await repo.listAllForExport({ userId: req.user.id, status, q, from, to });

      const headers = [
        "id",
        "created_at",
        "slot_label",
        "attempt_number",
        "phone_number",
        "amount",
        "status",
        "mpesa_receipt_number",
        "result_desc",
        "checkout_request_id",
        "reference"
      ];

      const lines = [headers.join(",")];
      for (const row of rows) {
        lines.push(headers.map((h) => escapeCsvCell(row[h])).join(","));
      }

      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", 'attachment; filename="transactions.csv"');
      return res.status(200).send(lines.join("\r\n"));
    } catch (err) {
      return next(err);
    }
  });

  router.get("/:id/events", requireAuth, async (req, res, next) => {
    try {
      const initialTx = await repo.findById(req.params.id, req.user.id);
      if (!initialTx) {
        return res.status(404).json({ error: "Transaction not found" });
      }

      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      if (typeof res.flushHeaders === "function") {
        res.flushHeaders();
      }

      let closed = false;
      let latestTx = initialTx;
      let unsubscribe = null;
      let pollInterval = null;
      let pingInterval = null;
      let maxTimeout = null;

      function isTerminalComplete(tx) {
        return (
          tx &&
          tx.status !== "PENDING" &&
          (tx.status !== "SUCCESS" ||
            Boolean(tx.mpesa_receipt_number) ||
            config.paymentProvider === "mock")
        );
      }

      function sendStatus(tx) {
        if (closed || !tx) return;
        latestTx = tx;
        res.write(`event: status\ndata: ${JSON.stringify(tx)}\n\n`);
      }

      function closeStream() {
        if (closed) return;
        closed = true;
        if (unsubscribe) unsubscribe();
        if (pollInterval) clearInterval(pollInterval);
        if (pingInterval) clearInterval(pingInterval);
        if (maxTimeout) clearTimeout(maxTimeout);
        try {
          res.end();
        } catch {
          // Ignore close errors
        }
      }

      sendStatus(initialTx);
      if (isTerminalComplete(initialTx)) {
        closeStream();
        return;
      }

      if (eventBus) {
        unsubscribe = eventBus.subscribeTransaction(initialTx.id, (nextTx) => {
          sendStatus(nextTx);
          if (isTerminalComplete(nextTx)) {
            closeStream();
          }
        });
      }

      pollInterval = setInterval(async () => {
        if (closed) return;
        try {
          const fresh = await repo.findById(initialTx.id, req.user.id);
          if (!fresh) {
            closeStream();
            return;
          }
          const synced = await syncTransactionStatus(fresh);
          if (
            synced &&
            (synced.status !== latestTx.status ||
              synced.mpesa_receipt_number !== latestTx.mpesa_receipt_number ||
              synced.result_desc !== latestTx.result_desc)
          ) {
            sendStatus(synced);
          }
          if (isTerminalComplete(synced)) {
            closeStream();
          }
        } catch {
          // Ignore transient SSE poll errors
        }
      }, 3500);

      pingInterval = setInterval(() => {
        if (!closed) res.write(": ping\n\n");
      }, 15_000);

      maxTimeout = setTimeout(closeStream, 110_000);
      req.on("close", closeStream);
    } catch (err) {
      return next(err);
    }
  });

  router.get("/:id", requireAuth, async (req, res, next) => {
    try {
      const tx = await repo.findById(req.params.id, req.user.id);
      if (!tx) {
        return res.status(404).json({ error: "Transaction not found" });
      }
      const synced = await syncTransactionStatus(tx);
      return res.status(200).json(synced);
    } catch (err) {
      return next(err);
    }
  });

  router.get("/", requireAuth, async (req, res, next) => {
    try {
      const status = typeof req.query.status === "string" ? req.query.status : "ALL";
      const q = typeof req.query.q === "string" ? req.query.q : "";
      const { from, to } = parseDateRangeQuery(req.query);
      const page = Number(req.query.page || 1);
      const pageSize = Number(req.query.pageSize || 10);

      const result = await repo.listTransactions({
        userId: req.user.id,
        status,
        q,
        from,
        to,
        page,
        pageSize
      });
      return res.status(200).json(result);
    } catch (err) {
      return next(err);
    }
  });

  return router;
}
