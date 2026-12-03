import { resolveTransactionStatus, sanitizeMpesaReceipt } from "./validation.js";

const RECEIPT_CANDIDATE_KEYS = [
  "mpesa_receipt_number",
  "mpesa_receipt",
  "mpesa_code",
  "receipt_number",
  "MpesaReceiptNumber",
  "transaction_code",
  "trans_id",
  "receipt"
];

/**
 * Extract a genuine M-Pesa receipt code (if present) and any fallback descriptive note
 * from PrintPay or Daraja response/callback fields.
 */
export function extractReceiptAndNote(obj) {
  if (!obj || typeof obj !== "object") {
    return { receiptNumber: null, fallbackNote: null };
  }

  let receiptNumber = null;
  let fallbackNote = null;

  for (const key of RECEIPT_CANDIDATE_KEYS) {
    const val = obj[key];
    if (typeof val !== "string") continue;
    const trimmed = val.trim();
    if (!trimmed) continue;

    const cleanReceipt = sanitizeMpesaReceipt(trimmed);
    if (cleanReceipt) {
      if (!receiptNumber) receiptNumber = cleanReceipt;
    } else if (!fallbackNote) {
      fallbackNote = trimmed;
    }
  }

  return { receiptNumber, fallbackNote };
}

/**
 * Parse either a flat PrintPay callback JSON payload or a nested Daraja stkCallback payload.
 */
export function extractPrintPayOrDarajaCallback(body) {
  if (!body || typeof body !== "object") return null;

  // PrintPay flat callback format
  if (body.checkout_id || body.checkout_request_id) {
    const { receiptNumber, fallbackNote } = extractReceiptAndNote(body);
    return {
      merchantRequestId: body.merchant_request_id ? String(body.merchant_request_id) : null,
      checkoutRequestId: String(body.checkout_id || body.checkout_request_id),
      resultCode:
        body.result_code !== undefined && body.result_code !== null
          ? String(body.result_code)
          : "",
      statusHint: body.status ? String(body.status) : "",
      resultDesc: String(body.result_desc || body.message || fallbackNote || ""),
      receiptNumber,
      amountPaid:
        body.amount !== undefined && body.amount !== null ? Number(body.amount) : null,
      phonePaid:
        body.phone || body.phone_number ? String(body.phone || body.phone_number) : null
    };
  }

  // Safaricom Daraja nested callback format
  const stk = body?.Body?.stkCallback;
  if (!stk || !stk.CheckoutRequestID) return null;

  const items = Array.isArray(stk.CallbackMetadata?.Item) ? stk.CallbackMetadata.Item : [];
  const meta = {};
  for (const item of items) {
    if (item && typeof item.Name === "string") {
      meta[item.Name] = item.Value;
    }
  }

  const rawReceipt = meta.MpesaReceiptNumber ? String(meta.MpesaReceiptNumber) : null;

  return {
    merchantRequestId: stk.MerchantRequestID ? String(stk.MerchantRequestID) : null,
    checkoutRequestId: String(stk.CheckoutRequestID),
    resultCode:
      stk.ResultCode !== undefined && stk.ResultCode !== null ? String(stk.ResultCode) : "",
    statusHint: "",
    resultDesc: String(stk.ResultDesc || ""),
    receiptNumber: sanitizeMpesaReceipt(rawReceipt),
    amountPaid: meta.Amount ?? null,
    phonePaid: meta.PhoneNumber ? String(meta.PhoneNumber) : null
  };
}

/**
 * Create a PrintPay C2B STK Push gateway client (`https://printpay.site/api`).
 */
export function createPrintPayGateway(config, fetchImpl = globalThis.fetch) {
  const baseUrl = String(config.printpayBaseUrl || "https://printpay.site/api").replace(
    /\/+$/,
    ""
  );

  async function initiateStkPush({ phoneNumber, amount, apiKeyOverride = null }) {
    const form = new URLSearchParams({
      x_api_key: apiKeyOverride || config.printpayApiKey,
      phone_number: phoneNumber,
      amount: String(amount)
    });

    const res = await fetchImpl(`${baseUrl}/stk_push`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json"
      },
      body: form.toString(),
      signal: AbortSignal.timeout(30_000)
    });

    const data = await res.json().catch(() => ({}));
    const checkoutId =
      data.checkout_id || data.checkout_request_id || data.CheckoutRequestID || null;
    const isSuccess =
      res.ok && String(data.status || "").toLowerCase() === "success" && Boolean(checkoutId);

    if (!isSuccess) {
      return {
        ok: false,
        merchantRequestId: data.merchant_request_id ? String(data.merchant_request_id) : null,
        checkoutRequestId: checkoutId ? String(checkoutId) : null,
        responseCode: String(data.result_code || data.code || res.status),
        responseDescription:
          data.message || data.error || "Gateway rejected STK Push request"
      };
    }

    return {
      ok: true,
      merchantRequestId: data.merchant_request_id ? String(data.merchant_request_id) : null,
      checkoutRequestId: String(checkoutId),
      responseCode: "0",
      responseDescription: data.message || "STK Push prompt sent"
    };
  }

  async function queryStkStatus(checkoutRequestId, { apiKeyOverride = null } = {}) {
    if (!checkoutRequestId) return null;

    const url = `${baseUrl}/stk_push?check_status=${encodeURIComponent(checkoutRequestId)}`;
    const headers = { Accept: "application/json" };
    if (apiKeyOverride) {
      headers["X-Api-Key"] = apiKeyOverride;
    }
    const res = await fetchImpl(url, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(30_000)
    });

    if (!res.ok) return null;
    const data = await res.json().catch(() => ({}));

    if (String(data.status || "").toLowerCase() === "error") {
      return null;
    }

    const resolved = resolveTransactionStatus({
      resultCode: data.result_code,
      statusHint: data.status
    });

    if (!resolved || resolved === "PENDING") {
      return null;
    }

    const resultCode =
      data.result_code !== undefined && data.result_code !== null
        ? String(data.result_code)
        : resolved === "SUCCESS"
          ? "0"
          : "";

    const { receiptNumber, fallbackNote } = extractReceiptAndNote(data);

    const amountPaid =
      data.amount !== undefined && data.amount !== null ? Number(data.amount) : null;

    return {
      status: resolved,
      resultCode,
      resultDesc:
        data.result_desc ||
        data.message ||
        fallbackNote ||
        (resolved === "SUCCESS"
          ? "Confirmed via status check"
          : `Payment ${resolved.toLowerCase().replace("_", " ")}`),
      receiptNumber,
      amountPaid
    };
  }

  return {
    initiateStkPush,
    queryStkStatus,
    extractCallbackFields: extractPrintPayOrDarajaCallback
  };
}
