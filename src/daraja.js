import crypto from "node:crypto";
import {
  createPrintPayGateway,
  extractPrintPayOrDarajaCallback
} from "./printpay.js";
import { resolveTransactionStatus } from "./validation.js";

/**
 * Create the active payment gateway client (`printpay`, `mock`, or `daraja`).
 */
export function createGateway(config, fetchImpl = globalThis.fetch) {
  if (config.paymentProvider === "printpay") {
    return createPrintPayGateway(config, fetchImpl);
  }

  let cachedToken = null;
  let tokenExpiresAt = 0;

  /**
   * Build Daraja YYYYMMDDHHmmss timestamp in Africa/Nairobi (UTC+3) and Base64 password.
   */
  function buildTimestampAndPassword(date = new Date()) {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Africa/Nairobi",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false
    }).formatToParts(date);

    const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    const hour = map.hour === "24" ? "00" : map.hour;
    const timestamp = `${map.year}${map.month}${map.day}${hour}${map.minute}${map.second}`;
    const password = Buffer.from(
      `${config.shortcode}${config.passkey}${timestamp}`
    ).toString("base64");

    return { timestamp, password };
  }

  async function getAccessToken() {
    const now = Date.now();
    if (cachedToken && now < tokenExpiresAt - 30_000) {
      return cachedToken;
    }

    const credentials = Buffer.from(
      `${config.consumerKey}:${config.consumerSecret}`
    ).toString("base64");

    const res = await fetchImpl(
      `${config.mpesaBaseUrl}/oauth/v1/generate?grant_type=client_credentials`,
      {
        method: "GET",
        headers: { Authorization: `Basic ${credentials}` },
        signal: AbortSignal.timeout(15000)
      }
    );

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Daraja OAuth failed (${res.status}): ${text.slice(0, 200)}`);
    }

    const data = await res.json();
    if (!data?.access_token) {
      throw new Error("Daraja OAuth response missing access_token");
    }

    cachedToken = data.access_token;
    tokenExpiresAt = now + Number(data.expires_in || 3599) * 1000;
    return cachedToken;
  }

  async function initiateStkPush({ phoneNumber, amount, accountReference, transactionDesc }) {
    if (config.paymentProvider === "mock" || config.mpesaMode === "mock") {
      const suffix = crypto.randomBytes(4).toString("hex").toUpperCase();
      return {
        ok: true,
        merchantRequestId: `MOCK-MR-${suffix}`,
        checkoutRequestId: `ws_CO_MOCK_${Date.now()}_${suffix}`,
        responseCode: "0",
        responseDescription: "Success. Request accepted for processing (Mock Sandbox)"
      };
    }

    const token = await getAccessToken();
    const { timestamp, password } = buildTimestampAndPassword();

    const payload = {
      BusinessShortCode: config.shortcode,
      Password: password,
      Timestamp: timestamp,
      TransactionType: config.transactionType || "CustomerPayBillOnline",
      Amount: amount,
      PartyA: phoneNumber,
      PartyB: config.shortcode,
      PhoneNumber: phoneNumber,
      CallBackURL: config.callbackUrl,
      AccountReference: String(accountReference || "PaymentPrompt").slice(0, 12),
      TransactionDesc: String(transactionDesc || "STK Push Payment").slice(0, 40)
    };

    const res = await fetchImpl(`${config.mpesaBaseUrl}/mpesa/stkpush/v1/processrequest`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000)
    });

    const data = await res.json().catch(() => ({}));
    const accepted = res.ok && String(data.ResponseCode) === "0";

    if (!accepted) {
      return {
        ok: false,
        merchantRequestId: data.MerchantRequestID || null,
        checkoutRequestId: data.CheckoutRequestID || null,
        responseCode: String(data.ResponseCode || data.errorCode || res.status),
        responseDescription:
          data.ResponseDescription ||
          data.errorMessage ||
          "Gateway rejected STK Push request"
      };
    }

    return {
      ok: true,
      merchantRequestId: data.MerchantRequestID,
      checkoutRequestId: data.CheckoutRequestID,
      responseCode: String(data.ResponseCode),
      responseDescription: data.ResponseDescription || "Accepted for processing"
    };
  }

  async function queryStkStatus(checkoutRequestId) {
    if (config.paymentProvider === "mock" || config.mpesaMode === "mock" || !checkoutRequestId) {
      return null;
    }

    const token = await getAccessToken();
    const { timestamp, password } = buildTimestampAndPassword();

    const res = await fetchImpl(`${config.mpesaBaseUrl}/mpesa/stkpushquery/v1/query`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        BusinessShortCode: config.shortcode,
        Password: password,
        Timestamp: timestamp,
        CheckoutRequestID: checkoutRequestId
      }),
      signal: AbortSignal.timeout(15000)
    });

    if (!res.ok) return null;
    const data = await res.json().catch(() => ({}));
    if (data.ResultCode === undefined || data.ResultCode === null) {
      return null;
    }

    const resolved = resolveTransactionStatus({ resultCode: data.ResultCode });
    if (!resolved || resolved === "PENDING") return null;

    return {
      status: resolved,
      resultCode: String(data.ResultCode),
      resultDesc: data.ResultDesc || "Reconciled via STK Query",
      receiptNumber: null,
      amountPaid: null
    };
  }

  return {
    buildTimestampAndPassword,
    getAccessToken,
    initiateStkPush,
    queryStkStatus,
    extractCallbackFields: extractPrintPayOrDarajaCallback
  };
}
