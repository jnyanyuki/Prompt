/**
 * Query the payment gateway for stale PENDING prompts and SUCCESS transactions missing receipts.
 */
export async function reconcileStalePending({ repo, gateway }) {
  const cutoffIso = new Date(Date.now() - 60_000).toISOString();
  const since24hIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  const stale = await repo.findStalePending(cutoffIso, 25);
  const missingReceipts = await repo.findSuccessMissingReceipt(since24hIso, 25);
  const candidates = [...stale, ...missingReceipts];

  let updated = 0;
  let errors = 0;

  for (const tx of candidates) {
    try {
      const statusRes = await gateway.queryStkStatus(tx.checkout_request_id);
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

      await repo.applyReconciliationAtomic({
        id: tx.id,
        nextStatus,
        resultCode: statusRes.resultCode,
        resultDesc,
        receiptNumber
      });
      updated += 1;
    } catch (err) {
      errors += 1;
      console.error(`Reconciliation failed for ${tx.id}:`, err?.message || err);
    }
  }

  return {
    checked: candidates.length,
    updated,
    errors
  };
}
