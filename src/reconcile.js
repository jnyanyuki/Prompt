import { decryptSecret } from "./auth.js";

/**
 * Resolve optional encrypted merchant API key override for a transaction owner.
 */
export async function resolveOwnerGatewayKey({ repo, config, userId }) {
  if (!userId || !config || typeof repo?.findUserById !== "function") return null;
  try {
    const owner = await repo.findUserById(userId);
    if (!owner?.gateway_api_key_enc) return null;
    return decryptSecret(config, owner.gateway_api_key_enc);
  } catch {
    return null;
  }
}

/**
 * Query the payment gateway for stale PENDING prompts, missing receipts, and prune expired sessions.
 */
export async function reconcileStalePending({ repo, gateway, config = null, eventBus = null }) {
  const nowIso = new Date().toISOString();
  const prunedSessions =
    typeof repo.deleteExpiredSessions === "function"
      ? await repo.deleteExpiredSessions(nowIso).catch(() => 0)
      : 0;

  const cutoffIso = new Date(Date.now() - 60_000).toISOString();
  const since24hIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  const stale = await repo.findStalePending(cutoffIso, 25);
  const missingReceipts = await repo.findSuccessMissingReceipt(since24hIso, 25);
  const candidates = [...stale, ...missingReceipts];

  let updated = 0;
  let errors = 0;

  for (const tx of candidates) {
    try {
      const apiKeyOverride = await resolveOwnerGatewayKey({
        repo,
        config,
        userId: tx.user_id
      });
      const statusRes = await gateway.queryStkStatus(tx.checkout_request_id, { apiKeyOverride });
      if (!statusRes || !statusRes.status || statusRes.status === "PENDING") continue;
      if (tx.status === "SUCCESS" && !statusRes.receiptNumber) continue;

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
        resultDesc = "Amount mismatch detected during reconciliation";
        receiptNumber = null;
      }

      const reconciled = await repo.applyReconciliationAtomic({
        id: tx.id,
        nextStatus,
        resultCode: statusRes.resultCode,
        resultDesc,
        receiptNumber
      });
      if (reconciled?.updated && reconciled.transaction) {
        updated += 1;
        eventBus?.publishTransactionUpdate(reconciled.transaction);
      }
    } catch (err) {
      errors += 1;
      console.error(`Reconciliation failed for ${tx.id}:`, err?.message || err);
    }
  }

  return {
    checked: candidates.length,
    updated,
    errors,
    prunedSessions
  };
}
