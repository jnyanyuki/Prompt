import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { createRepository } from "../src/db.js";
import { createGateway } from "../src/daraja.js";
import { createApp } from "../src/app.js";
import { bootstrapAdminFromEnv } from "../src/auth.js";
import { generateTotpCode, generateTotpSecret, verifyTotpCode } from "../src/totp.js";
import { UpstashRateLimitStore } from "../src/security.js";
import { reconcileStalePending } from "../src/reconcile.js";
import {
  escapeCsvCell,
  mapResultCodeToStatus,
  maskPhone,
  normalizePhone,
  resolveTransactionStatus,
  sanitizeMpesaReceipt,
  validateAmount
} from "../src/validation.js";

async function startTestServer(overrides = {}, fetchImpl = globalThis.fetch) {
  const config = loadConfig({
    DATABASE_URL: "",
    DATABASE_URL_POOLED: "",
    DB_PATH: ":memory:",
    PAYMENT_PROVIDER: "mock",
    PRINTPAY_API_KEY: "",
    MPESA_MODE: "mock",
    CALLBACK_AUTH_TOKEN: "test-secret-token",
    PROFILE_ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    STK_RATE_LIMIT_MAX: "100",
    AUTH_RATE_LIMIT_MAX: "100",
    ADMIN_EMAIL: "",
    ADMIN_PASSWORD: "",
    CRON_SECRET: "test-cron-secret-1234",
    ...overrides
  });
  const repo = createRepository(config);
  await repo.init();
  const gateway = createGateway(config, fetchImpl);
  const app = createApp({ config, repo, gateway });

  const server = await new Promise((resolve) => {
    const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
  });

  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    repo,
    config,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await repo.close();
    }
  };
}

function extractSessionCookie(res) {
  const setCookie = res.headers.get("set-cookie");
  if (!setCookie) return "";
  return setCookie.split(";")[0];
}

async function registerTestUser(
  baseUrl,
  {
    email = "operator@example.com",
    password = "StrongPassword123",
    full_name = "Test Operator",
    business_name = "Counter One"
  } = {}
) {
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password, full_name, business_name })
  });
  const body = await res.json();
  assert.equal(res.status, 201, `Failed to register test user: ${JSON.stringify(body)}`);
  const cookie = extractSessionCookie(res);
  assert.ok(cookie, "Expected Set-Cookie header on registration");
  return { cookie, user: body.user, stats: body.stats };
}

function buildDarajaCallback({ checkoutRequestId, merchantRequestId = "MR-1", resultCode, resultDesc, receipt }) {
  const items = [
    { Name: "Amount", Value: 100 },
    { Name: "PhoneNumber", Value: 254712345678 }
  ];
  if (receipt) {
    items.push({ Name: "MpesaReceiptNumber", Value: receipt });
  }
  return {
    Body: {
      stkCallback: {
        MerchantRequestID: merchantRequestId,
        CheckoutRequestID: checkoutRequestId,
        ResultCode: resultCode,
        ResultDesc: resultDesc,
        CallbackMetadata: { Item: items }
      }
    }
  };
}

describe("Configuration and validation helpers", () => {
  it("reads DATABASE_URL, DATABASE_URL_POOLED, and gateway settings", async () => {
    const cfg = loadConfig({
      DATABASE_URL: "postgresql://user:pass@ep-host/neondb?sslmode=require",
      DATABASE_URL_POOLED: "postgresql://user:pass@ep-host-pooler/neondb?sslmode=require",
      PAYMENT_PROVIDER: "printpay",
      PRINTPAY_API_KEY: "rk_test_key"
    });
    assert.equal(cfg.databaseUrl, "postgresql://user:pass@ep-host/neondb?sslmode=require");
    assert.equal(
      cfg.databaseUrlPooled,
      "postgresql://user:pass@ep-host-pooler/neondb?sslmode=require"
    );
    assert.equal(cfg.paymentProvider, "printpay");
    assert.equal(cfg.printpayApiKey, "rk_test_key");

    const pgRepo = createRepository(cfg);
    assert.equal(pgRepo.dialect, "postgres");
    await pgRepo.close();
  });

  it("normalizes Kenyan phone formats and rejects invalid numbers", () => {
    assert.equal(normalizePhone("0712345678"), "254712345678");
    assert.equal(normalizePhone("0112 345 678"), "254112345678");
    assert.equal(normalizePhone("+254 712-345-678"), "254712345678");
    assert.equal(normalizePhone("254712345678"), "254712345678");
    assert.equal(normalizePhone("712345678"), "254712345678");
    assert.equal(normalizePhone("12345"), null);
    assert.equal(normalizePhone("254812345678"), null);
    assert.equal(normalizePhone(""), null);
  });

  it("validates positive integer KES amounts", () => {
    assert.equal(validateAmount(1), 1);
    assert.equal(validateAmount("250"), 250);
    assert.equal(validateAmount(0), null);
    assert.equal(validateAmount(-50), null);
    assert.equal(validateAmount(12.5), null);
    assert.equal(validateAmount("abc"), null);
    assert.equal(validateAmount(300000), null);
  });

  it("maps Daraja/PrintPay result codes and status strings", () => {
    assert.equal(mapResultCodeToStatus(0), "SUCCESS");
    assert.equal(mapResultCodeToStatus(1032), "CANCELLED");
    assert.equal(mapResultCodeToStatus(1037), "TIMED_OUT");
    assert.equal(mapResultCodeToStatus(1), "TIMED_OUT");
    assert.equal(mapResultCodeToStatus(2001), "FAILED");

    assert.equal(resolveTransactionStatus({ statusHint: "SUCCESS" }), "SUCCESS");
    assert.equal(resolveTransactionStatus({ statusHint: "PENDING" }), "PENDING");
    assert.equal(resolveTransactionStatus({ statusHint: "FAILED" }), "FAILED");
    assert.equal(resolveTransactionStatus({ resultCode: 1032, statusHint: "FAILED" }), "CANCELLED");
    assert.equal(resolveTransactionStatus({ resultCode: 0, statusHint: "SUCCESS" }), "SUCCESS");
    assert.equal(maskPhone("254712345678"), "254712***678");
  });

  it("escapes CSV cells and neutralizes formula injection", () => {
    assert.equal(escapeCsvCell("=CMD()"), "'=CMD()");
    assert.equal(escapeCsvCell("+123"), "'+123");
    assert.equal(escapeCsvCell("hello, \"world\""), "\"hello, \"\"world\"\"\"");
  });

  it("validates genuine M-Pesa receipt codes and rejects descriptive notes", () => {
    assert.equal(sanitizeMpesaReceipt("TGR7XYZ890"), "TGR7XYZ890");
    assert.equal(sanitizeMpesaReceipt(" ucd4k9x2pq "), "UCD4K9X2PQ");
    assert.equal(sanitizeMpesaReceipt("0 - The service request is processed successfully."), null);
    assert.equal(sanitizeMpesaReceipt("1234567890"), null);
    assert.equal(sanitizeMpesaReceipt("ABCDEFGHIJ"), null);
    assert.equal(sanitizeMpesaReceipt(""), null);
    assert.equal(sanitizeMpesaReceipt(null), null);
  });
});

describe("Mock STK Push API, callback idempotency, and records", () => {
  let ctx;
  let cookie;

  beforeEach(async () => {
    ctx = await startTestServer();
    ({ cookie } = await registerTestUser(ctx.baseUrl));
  });

  afterEach(async () => {
    await ctx.close();
  });

  it("serves health, config, and single-page UI with auth, profile modal, and three ready input groups", async () => {
    const healthRes = await fetch(`${ctx.baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.provider, "mock");
    assert.equal(health.db, "sqlite");

    const htmlRes = await fetch(`${ctx.baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /id="authView"/);
    assert.match(html, /id="consoleView"/);
    assert.match(html, /id="profileModal"/);
    assert.match(html, /id="mobileDeckMinusBtn"/);
    assert.match(html, /id="mobileDeckPlusBtn"/);
    assert.match(html, /id="desktopAddSetBtn"/);
    assert.match(html, /id="desktopRemoveSetBtn"/);
    assert.match(html, /Prompt 1/);
    assert.match(html, /Prompt 2/);
    assert.match(html, /Prompt 3/);
    assert.match(html, /Transaction Records/);
  });

  it("initiates three independent concurrent STK pushes for the three prompt groups", async () => {
    const payloads = [
      { phone_number: "0712345671", amount: 100, slot_label: "Prompt 1" },
      { phone_number: "+254712345672", amount: 250, slot_label: "Prompt 2" },
      { phone_number: "0112345673", amount: 500, slot_label: "Prompt 3" }
    ];

    const responses = await Promise.all(
      payloads.map((body, idx) =>
        fetch(`${ctx.baseUrl}/api/payments/stk-push`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Cookie: cookie,
            "Idempotency-Key": `slot-key-${idx}`
          },
          body: JSON.stringify(body)
        })
      )
    );

    const results = await Promise.all(responses.map((r) => r.json()));
    for (let i = 0; i < responses.length; i += 1) {
      assert.equal(responses[i].status, 201);
      assert.equal(results[i].status, "PENDING");
      assert.equal(results[i].slot_label, payloads[i].slot_label);
      assert.ok(results[i].checkout_request_id);
    }

    const checkoutIds = new Set(results.map((r) => r.checkout_request_id));
    assert.equal(checkoutIds.size, 3);
  });

  it("deduplicates repeated submissions sharing the same Idempotency-Key", async () => {
    const reqInit = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookie,
        "Idempotency-Key": "idem-unique-123"
      },
      body: JSON.stringify({ phone_number: "0712345678", amount: 150, slot_label: "Prompt 1" })
    };

    const res1 = await fetch(`${ctx.baseUrl}/api/payments/stk-push`, reqInit);
    const body1 = await res1.json();
    assert.equal(res1.status, 201);

    const res2 = await fetch(`${ctx.baseUrl}/api/payments/stk-push`, reqInit);
    const body2 = await res2.json();
    assert.equal(res2.status, 200);
    assert.equal(body2.transaction_id, body1.transaction_id);
    assert.equal(body2.deduplicated, true);

    const listRes = await fetch(`${ctx.baseUrl}/api/payments`, {
      headers: { Cookie: cookie }
    });
    const list = await listRes.json();
    assert.equal(list.total, 1);
  });

  it("rejects unauthorized callbacks and applies valid SUCCESS callback idempotently", async () => {
    const createRes = await fetch(`${ctx.baseUrl}/api/payments/stk-push`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ phone_number: "0712345678", amount: 300, slot_label: "Prompt 1" })
    });
    const created = await createRes.json();

    const callbackPayload = buildDarajaCallback({
      checkoutRequestId: created.checkout_request_id,
      merchantRequestId: created.merchant_request_id,
      resultCode: 0,
      resultDesc: "The service request is processed successfully.",
      receipt: "TLX9001122"
    });

    const unauthRes = await fetch(`${ctx.baseUrl}/api/payments/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(callbackPayload)
    });
    assert.equal(unauthRes.status, 401);

    const cbRes1 = await fetch(
      `${ctx.baseUrl}/api/payments/callback?token=test-secret-token`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(callbackPayload)
      }
    );
    assert.equal(cbRes1.status, 200);

    const txRes = await fetch(`${ctx.baseUrl}/api/payments/${created.transaction_id}`, {
      headers: { Cookie: cookie }
    });
    const tx = await txRes.json();
    assert.equal(tx.status, "SUCCESS");
    assert.equal(tx.mpesa_receipt_number, "TLX9001122");

    const cbRes2 = await fetch(
      `${ctx.baseUrl}/api/payments/callback?token=test-secret-token`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(callbackPayload)
      }
    );
    const cb2Json = await cbRes2.json();
    assert.equal(cbRes2.status, 200);
    assert.match(cb2Json.ResultDesc, /Duplicate/);

    const logs = await ctx.repo.listCallbackLogsForTransaction(created.transaction_id);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].outcome, "APPLIED");
  });

  it("handles CANCELLED and TIMED_OUT callbacks and prevents terminal state overwrite", async () => {
    const r1 = await (
      await fetch(`${ctx.baseUrl}/api/payments/stk-push`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ phone_number: "0711111111", amount: 50, slot_label: "Prompt 2" })
      })
    ).json();

    const r2 = await (
      await fetch(`${ctx.baseUrl}/api/payments/stk-push`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ phone_number: "0722222222", amount: 75, slot_label: "Prompt 3" })
      })
    ).json();

    await fetch(`${ctx.baseUrl}/api/payments/callback?token=test-secret-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        buildDarajaCallback({
          checkoutRequestId: r1.checkout_request_id,
          resultCode: 1032,
          resultDesc: "Request cancelled by user"
        })
      )
    });

    await fetch(`${ctx.baseUrl}/api/payments/callback?token=test-secret-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        buildDarajaCallback({
          checkoutRequestId: r2.checkout_request_id,
          resultCode: 1037,
          resultDesc: "DS timeout user cannot be reached"
        })
      )
    });

    const tx1 = await (
      await fetch(`${ctx.baseUrl}/api/payments/${r1.transaction_id}`, {
        headers: { Cookie: cookie }
      })
    ).json();
    const tx2 = await (
      await fetch(`${ctx.baseUrl}/api/payments/${r2.transaction_id}`, {
        headers: { Cookie: cookie }
      })
    ).json();
    assert.equal(tx1.status, "CANCELLED");
    assert.equal(tx2.status, "TIMED_OUT");

    await fetch(`${ctx.baseUrl}/api/payments/callback?token=test-secret-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        buildDarajaCallback({
          checkoutRequestId: r1.checkout_request_id,
          resultCode: 0,
          resultDesc: "Late success",
          receipt: "LATE12345"
        })
      )
    });

    const tx1After = await (
      await fetch(`${ctx.baseUrl}/api/payments/${r1.transaction_id}`, {
        headers: { Cookie: cookie }
      })
    ).json();
    assert.equal(tx1After.status, "CANCELLED");
    assert.equal(tx1After.mpesa_receipt_number, null);

    const logs = await ctx.repo.listCallbackLogsForTransaction(r1.transaction_id);
    assert.equal(logs.length, 2);
    assert.equal(logs[1].outcome, "IGNORED_TERMINAL");
  });

  it("supports filtering, searching, pagination, summary metrics, and safe CSV export", async () => {
    const t1 = await (
      await fetch(`${ctx.baseUrl}/api/payments/stk-push`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ phone_number: "0710000001", amount: 120, slot_label: "Prompt 1" })
      })
    ).json();

    await fetch(`${ctx.baseUrl}/api/payments/${t1.transaction_id}/simulate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ outcome: "SUCCESS" })
    });

    await fetch(`${ctx.baseUrl}/api/payments/stk-push`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ phone_number: "0710000002", amount: 240, slot_label: "Prompt 2" })
    });

    await fetch(`${ctx.baseUrl}/api/payments/stk-push`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ phone_number: "0710000003", amount: 360, slot_label: "=FormulaSlot" })
    });

    const successList = await (
      await fetch(`${ctx.baseUrl}/api/payments?status=SUCCESS&page=1&pageSize=10`, {
        headers: { Cookie: cookie }
      })
    ).json();
    assert.equal(successList.total, 1);
    assert.equal(successList.summary.total_collected, 120);
    assert.equal(successList.summary.pending_count, 2);

    const searchList = await (
      await fetch(`${ctx.baseUrl}/api/payments?q=000002`, {
        headers: { Cookie: cookie }
      })
    ).json();
    assert.equal(searchList.total, 1);
    assert.equal(searchList.items[0].phone_number, "254710000002");

    const page2 = await (
      await fetch(`${ctx.baseUrl}/api/payments?page=2&pageSize=2`, {
        headers: { Cookie: cookie }
      })
    ).json();
    assert.equal(page2.totalPages, 2);
    assert.equal(page2.items.length, 1);

    const csvRes = await fetch(`${ctx.baseUrl}/api/payments/export`, {
      headers: { Cookie: cookie }
    });
    assert.equal(csvRes.status, 200);
    assert.match(csvRes.headers.get("content-type"), /text\/csv/);
    const csvText = await csvRes.text();
    assert.match(csvText, /'=FormulaSlot/);
    assert.match(csvText, /254710000001/);
  });
});

describe("Gateway C2B integration", () => {
  let ctx;
  let cookie;
  let calls;
  let nextInitiateResponse;
  let nextCheckStatusResponse;

  beforeEach(async () => {
    calls = [];
    nextInitiateResponse = {
      status: "success",
      checkout_id: "ws_CO_PRINTPAY_1001"
    };
    nextCheckStatusResponse = {
      id: "241",
      status: "PENDING",
      phone_number: "254712345678",
      amount: "100.00",
      mpesa_receipt_number: null
    };

    const stubFetch = async (url, init = {}) => {
      calls.push({ url: String(url), method: init.method || "GET", headers: init.headers, body: init.body });

      if (String(url).includes("/stk_push?check_status=")) {
        return new Response(JSON.stringify(nextCheckStatusResponse), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }

      if (String(url).endsWith("/stk_push") && init.method === "POST") {
        return new Response(JSON.stringify(nextInitiateResponse), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }

      throw new Error(`Unexpected upstream URL: ${url}`);
    };

    ctx = await startTestServer(
      {
        PAYMENT_PROVIDER: "printpay",
        PRINTPAY_API_KEY: "rk_stub_secret_key_12345",
        PRINTPAY_BASE_URL: "https://printpay.site/api"
      },
      stubFetch
    );
    ({ cookie } = await registerTestUser(ctx.baseUrl));
  });

  afterEach(async () => {
    await ctx.close();
  });

  it("exposes generic live config without leaking provider name or API key", async () => {
    const cfgRes = await fetch(`${ctx.baseUrl}/api/config`);
    assert.equal(cfgRes.status, 200);
    const cfgText = await cfgRes.text();
    const cfg = JSON.parse(cfgText);

    assert.equal(cfg.environment, "live");
    assert.equal(cfg.statusCheckEnabled, true);
    assert.equal(cfg.simulatorEnabled, false);
    assert.equal(/printpay/i.test(cfgText), false);
    assert.equal(cfgText.includes("rk_stub_secret_key_12345"), false);
  });

  it("posts URL-encoded x_api_key, phone_number, and amount to /stk_push and stores checkout_id", async () => {
    const res = await fetch(`${ctx.baseUrl}/api/payments/stk-push`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ phone_number: "0712345678", amount: 100, slot_label: "Prompt 1" })
    });
    const body = await res.json();

    assert.equal(res.status, 201);
    assert.equal(body.status, "PENDING");
    assert.equal(body.checkout_request_id, "ws_CO_PRINTPAY_1001");

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://printpay.site/api/stk_push");
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].headers["Content-Type"], "application/x-www-form-urlencoded");

    const sentForm = new URLSearchParams(calls[0].body);
    assert.equal(sentForm.get("x_api_key"), "rk_stub_secret_key_12345");
    assert.equal(sentForm.get("phone_number"), "254712345678");
    assert.equal(sentForm.get("amount"), "100");
  });

  it("records FAILED when upstream returns HTTP 200 with status=error", async () => {
    nextInitiateResponse = {
      status: "error",
      message: "Invalid merchant API key"
    };

    const res = await fetch(`${ctx.baseUrl}/api/payments/stk-push`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ phone_number: "0712345678", amount: 50, slot_label: "Prompt 2" })
    });
    const body = await res.json();

    assert.equal(res.status, 400);
    assert.equal(body.status, "FAILED");
    assert.equal(body.error, "Invalid merchant API key");

    const stored = await ctx.repo.findById(body.transaction_id);
    assert.equal(stored.status, "FAILED");
    assert.equal(stored.result_desc, "Invalid merchant API key");
  });

  it("enforces 5s grace delay on GET /api/payments/:id and syncs immediately via POST /api/payments/:id/check-status", async () => {
    const createRes = await fetch(`${ctx.baseUrl}/api/payments/stk-push`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ phone_number: "0712345678", amount: 100, slot_label: "Prompt 1" })
    });
    const created = await createRes.json();

    const poll1 = await (
      await fetch(`${ctx.baseUrl}/api/payments/${created.transaction_id}`, {
        headers: { Cookie: cookie }
      })
    ).json();
    assert.equal(poll1.status, "PENDING");
    assert.equal(
      calls.some((c) => c.url === "https://printpay.site/api/stk_push?check_status=ws_CO_PRINTPAY_1001"),
      false
    );

    const forcedPending = await (
      await fetch(`${ctx.baseUrl}/api/payments/${created.transaction_id}/check-status`, {
        method: "POST",
        headers: { Cookie: cookie }
      })
    ).json();
    assert.equal(forcedPending.transaction.status, "PENDING");
    assert.equal(
      calls.some((c) => c.url === "https://printpay.site/api/stk_push?check_status=ws_CO_PRINTPAY_1001"),
      true
    );

    nextCheckStatusResponse = {
      id: "241",
      status: "SUCCESS",
      phone_number: "254712345678",
      amount: "100.00",
      mpesa_receipt_number: "TGR7XYZ890"
    };

    const checkRes = await fetch(
      `${ctx.baseUrl}/api/payments/${created.transaction_id}/check-status`,
      { method: "POST", headers: { Cookie: cookie } }
    );
    assert.equal(checkRes.status, 200);
    const checked = await checkRes.json();

    assert.equal(checked.transaction.status, "SUCCESS");
    assert.equal(checked.transaction.mpesa_receipt_number, "TGR7XYZ890");
  });

  it("processes flat callback JSON idempotently and rejects terminal overwrites", async () => {
    nextInitiateResponse = { status: "success", checkout_id: "ws_CO_CB_1" };
    const t1 = await (
      await fetch(`${ctx.baseUrl}/api/payments/stk-push`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ phone_number: "0712345678", amount: 10, slot_label: "Prompt 1" })
      })
    ).json();

    const cbSuccess = {
      checkout_id: "ws_CO_CB_1",
      status: "SUCCESS",
      mpesa_receipt: "TGR7XYZ890",
      amount: 10,
      phone: "254712345678",
      result_code: 0
    };

    const cbRes = await fetch(`${ctx.baseUrl}/api/payments/callback?token=test-secret-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cbSuccess)
    });
    assert.equal(cbRes.status, 200);

    const tx1 = await ctx.repo.findById(t1.transaction_id);
    assert.equal(tx1.status, "SUCCESS");
    assert.equal(tx1.mpesa_receipt_number, "TGR7XYZ890");

    nextInitiateResponse = { status: "success", checkout_id: "ws_CO_CB_2" };
    const t2 = await (
      await fetch(`${ctx.baseUrl}/api/payments/stk-push`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ phone_number: "0712345679", amount: 25, slot_label: "Prompt 2" })
      })
    ).json();

    await fetch(`${ctx.baseUrl}/api/payments/callback?token=test-secret-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        checkout_id: "ws_CO_CB_2",
        status: "FAILED",
        result_code: 1032,
        amount: 25,
        phone: "254712345679"
      })
    });

    await fetch(`${ctx.baseUrl}/api/payments/callback?token=test-secret-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        checkout_id: "ws_CO_CB_2",
        status: "SUCCESS",
        mpesa_receipt: "LATE_IGNORED",
        result_code: 0
      })
    });

    const tx2 = await ctx.repo.findById(t2.transaction_id);
    assert.equal(tx2.status, "CANCELLED");
    assert.equal(tx2.mpesa_receipt_number, null);
  });

  it("ignores descriptive note in mpesa_receipt/mpesa_code and backfills real receipt via callback or check-status", async () => {
    nextInitiateResponse = { status: "success", checkout_id: "ws_CO_NOTE_TEST_1" };
    const created1 = await (
      await fetch(`${ctx.baseUrl}/api/payments/stk-push`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ phone_number: "0715529291", amount: 10, slot_label: "Prompt 1" })
      })
    ).json();

    nextCheckStatusResponse = {
      checkout_id: "ws_CO_NOTE_TEST_1",
      status: "FAILED",
      mpesa_receipt: "0 - The service request is processed successfully.",
      amount: 10,
      result_code: 0,
      mpesa_code: "0 - The service request is processed successfully."
    };

    const firstCheck = await (
      await fetch(`${ctx.baseUrl}/api/payments/${created1.transaction_id}/check-status`, {
        method: "POST",
        headers: { Cookie: cookie }
      })
    ).json();

    assert.equal(firstCheck.transaction.status, "SUCCESS");
    assert.equal(firstCheck.transaction.mpesa_receipt_number, null);
    assert.equal(
      firstCheck.transaction.result_desc,
      "0 - The service request is processed successfully."
    );

    const backfillCbRes = await fetch(
      `${ctx.baseUrl}/api/payments/callback?token=test-secret-token`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          checkout_id: "ws_CO_NOTE_TEST_1",
          status: "SUCCESS",
          mpesa_receipt: "UCD4K9X2PQ",
          amount: 10,
          result_code: 0
        })
      }
    );
    assert.equal(backfillCbRes.status, 200);

    const afterBackfill = await ctx.repo.findById(created1.transaction_id);
    assert.equal(afterBackfill.mpesa_receipt_number, "UCD4K9X2PQ");

    await fetch(`${ctx.baseUrl}/api/payments/callback?token=test-secret-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        checkout_id: "ws_CO_NOTE_TEST_1",
        status: "SUCCESS",
        mpesa_receipt: "OTHER99999",
        amount: 10,
        result_code: 0
      })
    });

    const afterOverwriteAttempt = await ctx.repo.findById(created1.transaction_id);
    assert.equal(afterOverwriteAttempt.mpesa_receipt_number, "UCD4K9X2PQ");

    nextInitiateResponse = { status: "success", checkout_id: "ws_CO_NOTE_TEST_2" };
    const created2 = await (
      await fetch(`${ctx.baseUrl}/api/payments/stk-push`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ phone_number: "0715529292", amount: 10, slot_label: "Prompt 2" })
      })
    ).json();

    await fetch(`${ctx.baseUrl}/api/payments/${created2.transaction_id}/check-status`, {
      method: "POST",
      headers: { Cookie: cookie }
    });

    nextCheckStatusResponse = {
      checkout_id: "ws_CO_NOTE_TEST_2",
      status: "SUCCESS",
      amount: 10,
      result_code: 0,
      mpesa_code: "TGR7XYZ890"
    };

    const secondCheck = await (
      await fetch(`${ctx.baseUrl}/api/payments/${created2.transaction_id}/check-status`, {
        method: "POST",
        headers: { Cookie: cookie }
      })
    ).json();
    assert.equal(secondCheck.transaction.status, "SUCCESS");
    assert.equal(secondCheck.transaction.mpesa_receipt_number, "TGR7XYZ890");
  });

  it("enforces single-active-PENDING-per-phone guard, tracks retry attempt_number, and blocks double-charge in attempt group", async () => {
    nextInitiateResponse = { status: "success", checkout_id: "ws_CO_RETRY_1" };
    const attempt1Res = await fetch(`${ctx.baseUrl}/api/payments/stk-push`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ phone_number: "0715529291", amount: 15, slot_label: "Prompt 1" })
    });
    const attempt1 = await attempt1Res.json();
    assert.equal(attempt1Res.status, 201);
    assert.equal(attempt1.attempt_number, 1);
    assert.ok(attempt1.attempt_group_id);

    const duplicatePhoneRes = await fetch(`${ctx.baseUrl}/api/payments/stk-push`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ phone_number: "+254715529291", amount: 15, slot_label: "Prompt 2" })
    });
    const duplicatePhoneBody = await duplicatePhoneRes.json();
    assert.equal(duplicatePhoneRes.status, 409);
    assert.equal(duplicatePhoneBody.active_transaction_id, attempt1.transaction_id);

    await fetch(`${ctx.baseUrl}/api/payments/callback?token=test-secret-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        checkout_id: "ws_CO_RETRY_1",
        status: "FAILED",
        result_code: 1037,
        result_desc: "DS timeout user cannot be reached."
      })
    });

    nextInitiateResponse = { status: "success", checkout_id: "ws_CO_RETRY_2" };
    const attempt2Res = await fetch(`${ctx.baseUrl}/api/payments/stk-push`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        phone_number: "0715529291",
        amount: 15,
        slot_label: "Prompt 1",
        attempt_group_id: attempt1.attempt_group_id,
        attempt_number: 2
      })
    });
    const attempt2 = await attempt2Res.json();
    assert.equal(attempt2Res.status, 201);
    assert.equal(attempt2.attempt_group_id, attempt1.attempt_group_id);
    assert.equal(attempt2.attempt_number, 2);

    await fetch(`${ctx.baseUrl}/api/payments/callback?token=test-secret-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        checkout_id: "ws_CO_RETRY_2",
        status: "SUCCESS",
        mpesa_receipt: "RETRYOK123",
        result_code: 0
      })
    });

    const attempt3Res = await fetch(`${ctx.baseUrl}/api/payments/stk-push`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        phone_number: "0715529291",
        amount: 15,
        slot_label: "Prompt 1",
        attempt_group_id: attempt1.attempt_group_id,
        attempt_number: 3
      })
    });
    const attempt3Body = await attempt3Res.json();
    assert.equal(attempt3Res.status, 409);
    assert.equal(attempt3Body.status, "SUCCESS");
    assert.equal(attempt3Body.mpesa_receipt_number, "RETRYOK123");

    const list = await (
      await fetch(`${ctx.baseUrl}/api/payments`, { headers: { Cookie: cookie } })
    ).json();
    assert.equal(list.items[0].attempt_number, 2);

    const csv = await (
      await fetch(`${ctx.baseUrl}/api/payments/export`, { headers: { Cookie: cookie } })
    ).text();
    assert.match(csv, /slot_label,attempt_number,phone_number/);
    assert.match(csv, /Prompt 1,2,254715529291/);
  });
});

describe("User profiles, authentication, and multi-user isolation", () => {
  let ctx;
  let upstreamCalls;

  beforeEach(async () => {
    upstreamCalls = [];
    const stubFetch = async (url, init = {}) => {
      upstreamCalls.push({ url: String(url), body: init.body });
      const idx = upstreamCalls.length;
      return new Response(
        JSON.stringify({ status: "success", checkout_id: `ws_CO_MULTI_${idx}` }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    ctx = await startTestServer(
      {
        PAYMENT_PROVIDER: "printpay",
        PRINTPAY_API_KEY: "rk_shared_platform_key_999",
        PRINTPAY_BASE_URL: "https://printpay.site/api"
      },
      stubFetch
    );
  });

  afterEach(async () => {
    await ctx.close();
  });

  it("requires authentication for payments and profile endpoints", async () => {
    const r1 = await fetch(`${ctx.baseUrl}/api/payments`);
    assert.equal(r1.status, 401);

    const r2 = await fetch(`${ctx.baseUrl}/api/payments/stk-push`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone_number: "0712345678", amount: 50 })
    });
    assert.equal(r2.status, 401);

    const r3 = await fetch(`${ctx.baseUrl}/api/auth/me`);
    assert.equal(r3.status, 401);

    const r4 = await fetch(`${ctx.baseUrl}/api/profile`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ full_name: "Hacker" })
    });
    assert.equal(r4.status, 401);
  });

  it("registers, prevents duplicate email, logs out, rejects invalid password, and signs back in", async () => {
    const alice = await registerTestUser(ctx.baseUrl, {
      email: "alice@shop.co.ke",
      password: "PasswordAlice123",
      full_name: "Alice Wambui",
      business_name: "Main Till"
    });
    assert.equal(alice.user.role, "admin");
    assert.equal(alice.user.email, "alice@shop.co.ke");

    const bob = await registerTestUser(ctx.baseUrl, {
      email: "bob@shop.co.ke",
      password: "PasswordBob123",
      full_name: "Bob Otieno",
      business_name: "Kiosk 2"
    });
    assert.equal(bob.user.role, "user");

    // Duplicate email -> 409
    const dupRes = await fetch(`${ctx.baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "ALICE@shop.co.ke",
        password: "AnotherPassword123",
        full_name: "Alice Clone"
      })
    });
    assert.equal(dupRes.status, 409);

    // Logout Alice
    const logoutRes = await fetch(`${ctx.baseUrl}/api/auth/logout`, {
      method: "POST",
      headers: { Cookie: alice.cookie }
    });
    assert.equal(logoutRes.status, 200);

    const afterLogout = await fetch(`${ctx.baseUrl}/api/auth/me`, {
      headers: { Cookie: alice.cookie }
    });
    assert.equal(afterLogout.status, 401);

    // Wrong password -> 401
    const badLogin = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "alice@shop.co.ke", password: "WrongPassword" })
    });
    assert.equal(badLogin.status, 401);

    // Valid login -> 200
    const goodLogin = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "alice@shop.co.ke", password: "PasswordAlice123" })
    });
    assert.equal(goodLogin.status, 200);
    const loginCookie = extractSessionCookie(goodLogin);
    const meRes = await fetch(`${ctx.baseUrl}/api/auth/me`, {
      headers: { Cookie: loginCookie }
    });
    assert.equal(meRes.status, 200);
  });

  it("isolates transactions, lookups, and CSV exports per user profile", async () => {
    const alice = await registerTestUser(ctx.baseUrl, {
      email: "alice@isolated.test",
      password: "PasswordAlice123",
      full_name: "Alice"
    });
    const bob = await registerTestUser(ctx.baseUrl, {
      email: "bob@isolated.test",
      password: "PasswordBob123",
      full_name: "Bob"
    });

    const aliceTx = await (
      await fetch(`${ctx.baseUrl}/api/payments/stk-push`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: alice.cookie },
        body: JSON.stringify({ phone_number: "0712000001", amount: 150, slot_label: "Alice Slot" })
      })
    ).json();

    const bobTx = await (
      await fetch(`${ctx.baseUrl}/api/payments/stk-push`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: bob.cookie },
        body: JSON.stringify({ phone_number: "0712000002", amount: 250, slot_label: "Bob Slot" })
      })
    ).json();

    // Alice only sees her own record
    const aliceList = await (
      await fetch(`${ctx.baseUrl}/api/payments`, { headers: { Cookie: alice.cookie } })
    ).json();
    assert.equal(aliceList.total, 1);
    assert.equal(aliceList.items[0].id, aliceTx.transaction_id);

    // Bob cannot read or check-status Alice's transaction -> 404
    const bobReadAlice = await fetch(`${ctx.baseUrl}/api/payments/${aliceTx.transaction_id}`, {
      headers: { Cookie: bob.cookie }
    });
    assert.equal(bobReadAlice.status, 404);

    const bobCheckAlice = await fetch(
      `${ctx.baseUrl}/api/payments/${aliceTx.transaction_id}/check-status`,
      { method: "POST", headers: { Cookie: bob.cookie } }
    );
    assert.equal(bobCheckAlice.status, 404);

    // Bob's CSV export contains only Bob's row
    const bobCsv = await (
      await fetch(`${ctx.baseUrl}/api/payments/export`, { headers: { Cookie: bob.cookie } })
    ).text();
    assert.match(bobCsv, new RegExp(bobTx.transaction_id));
    assert.equal(bobCsv.includes(aliceTx.transaction_id), false);
  });

  it("updates profile details, prompt labels, encrypted custom API key, and revokes old sessions on password change", async () => {
    const alice = await registerTestUser(ctx.baseUrl, {
      email: "alice@customkey.test",
      password: "PasswordAlice123",
      full_name: "Alice"
    });
    const bob = await registerTestUser(ctx.baseUrl, {
      email: "bob@customkey.test",
      password: "PasswordBob123",
      full_name: "Bob"
    });

    // Update profile & 3 prompt labels
    const patchRes = await fetch(`${ctx.baseUrl}/api/profile`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: alice.cookie },
      body: JSON.stringify({
        full_name: "Alice Kariuki",
        business_name: "Westlands Counter",
        phone_number: "0712345678",
        prompt_labels: ["Deposit", "Delivery", "Balance"]
      })
    });
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.user.full_name, "Alice Kariuki");
    assert.equal(patched.user.phone_number, "254712345678");
    assert.deepEqual(patched.user.prompt_labels, ["Deposit", "Delivery", "Balance"]);

    // Set custom encrypted API key for Alice
    const keyRes = await fetch(`${ctx.baseUrl}/api/profile/gateway-key`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: alice.cookie },
      body: JSON.stringify({ api_key: "rk_alice_custom_secret_7788" })
    });
    assert.equal(keyRes.status, 200);
    const keyBody = await keyRes.json();
    assert.equal(keyBody.user.has_custom_api_key, true);
    assert.equal(keyBody.user.gateway_key_last4, "7788");
    assert.equal(JSON.stringify(keyBody).includes("rk_alice_custom_secret_7788"), false);

    // Trigger STK push as Alice -> uses Alice's decrypted custom key
    await fetch(`${ctx.baseUrl}/api/payments/stk-push`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: alice.cookie },
      body: JSON.stringify({ phone_number: "0712111222", amount: 100, slot_label: "Deposit" })
    });
    assert.equal(
      new URLSearchParams(upstreamCalls[0].body).get("x_api_key"),
      "rk_alice_custom_secret_7788"
    );

    // Trigger STK push as Bob -> uses shared platform key
    await fetch(`${ctx.baseUrl}/api/payments/stk-push`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: bob.cookie },
      body: JSON.stringify({ phone_number: "0712111333", amount: 100, slot_label: "Prompt 1" })
    });
    assert.equal(
      new URLSearchParams(upstreamCalls[1].body).get("x_api_key"),
      "rk_shared_platform_key_999"
    );

    // Clear Alice's custom key -> reverts to shared platform key
    const clearKeyRes = await fetch(`${ctx.baseUrl}/api/profile/gateway-key`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: alice.cookie },
      body: JSON.stringify({ clear: true })
    });
    const clearedBody = await clearKeyRes.json();
    assert.equal(clearedBody.user.has_custom_api_key, false);

    await fetch(`${ctx.baseUrl}/api/payments/stk-push`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: alice.cookie },
      body: JSON.stringify({ phone_number: "0712111444", amount: 100, slot_label: "Deposit" })
    });
    assert.equal(
      new URLSearchParams(upstreamCalls[2].body).get("x_api_key"),
      "rk_shared_platform_key_999"
    );

    // Second login creates an older session; password change revokes other sessions
    const secondLogin = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "alice@customkey.test", password: "PasswordAlice123" })
    });
    const secondCookie = extractSessionCookie(secondLogin);

    const pwRes = await fetch(`${ctx.baseUrl}/api/profile/password`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: secondCookie },
      body: JSON.stringify({
        current_password: "PasswordAlice123",
        new_password: "NewPasswordAlice456"
      })
    });
    assert.equal(pwRes.status, 200);

    const oldSessionCheck = await fetch(`${ctx.baseUrl}/api/auth/me`, {
      headers: { Cookie: alice.cookie }
    });
    assert.equal(oldSessionCheck.status, 401);

    const currentSessionCheck = await fetch(`${ctx.baseUrl}/api/auth/me`, {
      headers: { Cookie: secondCookie }
    });
    assert.equal(currentSessionCheck.status, 200);
  });
});

describe("Admin panel RBAC, user management, global ledger, and webhook logs", () => {
  it("serves SPA index HTML for /admin and /admin/ routes", async () => {
    const ctx = await startTestServer();
    try {
      for (const adminPath of ["/admin", "/admin/"]) {
        const res = await fetch(`${ctx.baseUrl}${adminPath}`);
        assert.equal(res.status, 200);
        const contentType = res.headers.get("content-type") || "";
        assert.match(contentType, /text\/html/);
        const html = await res.text();
        assert.match(html, /id="adminView"/);
        assert.match(html, /id="authView"/);
      }
    } finally {
      await ctx.close();
    }
  });

  it("enforces admin role on all /api/admin/* endpoints", async () => {
    const ctx = await startTestServer();
    try {
      const admin = await registerTestUser(ctx.baseUrl, {
        email: "rbac-admin@example.com",
        password: "PasswordAdmin123",
        full_name: "RBAC Admin"
      });
      assert.equal(admin.user.role, "admin");

      const operator = await registerTestUser(ctx.baseUrl, {
        email: "rbac-operator@example.com",
        password: "PasswordUser123",
        full_name: "RBAC Operator"
      });
      assert.equal(operator.user.role, "user");

      const unauthOverview = await fetch(`${ctx.baseUrl}/api/admin/overview`);
      assert.equal(unauthOverview.status, 401);

      const endpoints = [
        ["GET", "/api/admin/overview"],
        ["GET", "/api/admin/users"],
        ["POST", "/api/admin/users", { email: "new@example.com", password: "Password123", full_name: "New User" }],
        ["PATCH", `/api/admin/users/${operator.user.id}`, { role: "admin" }],
        ["POST", `/api/admin/users/${operator.user.id}/reset-password`, { new_password: "NewPassword123" }],
        ["GET", "/api/admin/transactions"],
        ["GET", "/api/admin/transactions/export"],
        ["GET", "/api/admin/callbacks"]
      ];

      for (const [method, path, body] of endpoints) {
        const res = await fetch(`${ctx.baseUrl}${path}`, {
          method,
          headers: {
            Cookie: operator.cookie,
            ...(body ? { "Content-Type": "application/json" } : {})
          },
          ...(body ? { body: JSON.stringify(body) } : {})
        });
        assert.equal(res.status, 403, `${method} ${path} should forbid non-admin`);
      }

      const okOverview = await fetch(`${ctx.baseUrl}/api/admin/overview`, {
        headers: { Cookie: admin.cookie }
      });
      assert.equal(okOverview.status, 200);
    } finally {
      await ctx.close();
    }
  });

  it("supports admin overview, operator creation, role updates, and self-demote guard", async () => {
    const ctx = await startTestServer();
    try {
      const admin = await registerTestUser(ctx.baseUrl, {
        email: "ops-admin@example.com",
        password: "PasswordAdmin123",
        full_name: "Ops Admin",
        business_name: "HQ Desk"
      });

      const createRes = await fetch(`${ctx.baseUrl}/api/admin/users`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: admin.cookie },
        body: JSON.stringify({
          email: "cashier@example.com",
          password: "PasswordCashier123",
          full_name: "Cashier One",
          business_name: "Counter A",
          role: "user"
        })
      });
      assert.equal(createRes.status, 201);
      const createData = await createRes.json();
      assert.equal(createData.user.email, "cashier@example.com");
      assert.equal(createData.user.role, "user");
      assert.equal(createData.user.is_active, true);

      const selfDemote = await fetch(`${ctx.baseUrl}/api/admin/users/${admin.user.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Cookie: admin.cookie },
        body: JSON.stringify({ role: "user" })
      });
      assert.equal(selfDemote.status, 400);

      const promote = await fetch(`${ctx.baseUrl}/api/admin/users/${createData.user.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Cookie: admin.cookie },
        body: JSON.stringify({ role: "admin" })
      });
      assert.equal(promote.status, 200);
      assert.equal((await promote.json()).user.role, "admin");

      const demote = await fetch(`${ctx.baseUrl}/api/admin/users/${createData.user.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Cookie: admin.cookie },
        body: JSON.stringify({ role: "user" })
      });
      assert.equal(demote.status, 200);
      assert.equal((await demote.json()).user.role, "user");

      const listRes = await fetch(`${ctx.baseUrl}/api/admin/users?q=cashier`, {
        headers: { Cookie: admin.cookie }
      });
      assert.equal(listRes.status, 200);
      const listData = await listRes.json();
      assert.equal(listData.users.length, 1);
      assert.equal(listData.users[0].email, "cashier@example.com");
      assert.ok("tx_count" in listData.users[0]);

      const overviewRes = await fetch(`${ctx.baseUrl}/api/admin/overview`, {
        headers: { Cookie: admin.cookie }
      });
      assert.equal(overviewRes.status, 200);
      const overview = await overviewRes.json();
      assert.equal(overview.total_users, 2);
      assert.equal(overview.active_users, 2);
      assert.equal(overview.admin_count, 1);
    } finally {
      await ctx.close();
    }
  });

  it("supports suspending/reactivating operators and admin password resets with session revocation", async () => {
    const ctx = await startTestServer();
    try {
      const admin = await registerTestUser(ctx.baseUrl, {
        email: "sec-admin@example.com",
        password: "PasswordAdmin123",
        full_name: "Sec Admin"
      });
      const op = await registerTestUser(ctx.baseUrl, {
        email: "sec-op@example.com",
        password: "PasswordOp123",
        full_name: "Sec Operator"
      });

      const suspendRes = await fetch(`${ctx.baseUrl}/api/admin/users/${op.user.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Cookie: admin.cookie },
        body: JSON.stringify({ is_active: false })
      });
      assert.equal(suspendRes.status, 200);
      assert.equal((await suspendRes.json()).user.is_active, false);

      const oldSessionRes = await fetch(`${ctx.baseUrl}/api/auth/me`, {
        headers: { Cookie: op.cookie }
      });
      assert.ok(oldSessionRes.status === 401 || oldSessionRes.status === 403);

      const blockedLogin = await fetch(`${ctx.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "sec-op@example.com", password: "PasswordOp123" })
      });
      assert.equal(blockedLogin.status, 403);

      const reactivateRes = await fetch(`${ctx.baseUrl}/api/admin/users/${op.user.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Cookie: admin.cookie },
        body: JSON.stringify({ is_active: true })
      });
      assert.equal(reactivateRes.status, 200);
      assert.equal((await reactivateRes.json()).user.is_active, true);

      const freshLogin = await fetch(`${ctx.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "sec-op@example.com", password: "PasswordOp123" })
      });
      assert.equal(freshLogin.status, 200);
      const freshCookie = extractSessionCookie(freshLogin);

      const resetRes = await fetch(`${ctx.baseUrl}/api/admin/users/${op.user.id}/reset-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: admin.cookie },
        body: JSON.stringify({ new_password: "ResetOpPassword789" })
      });
      assert.equal(resetRes.status, 200);

      const revokedCheck = await fetch(`${ctx.baseUrl}/api/auth/me`, {
        headers: { Cookie: freshCookie }
      });
      assert.equal(revokedCheck.status, 401);

      const newPwLogin = await fetch(`${ctx.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "sec-op@example.com", password: "ResetOpPassword789" })
      });
      assert.equal(newPwLogin.status, 200);
    } finally {
      await ctx.close();
    }
  });

  it("exposes cross-user transactions, CSV export, and webhook callback audit logs", async () => {
    const fetchMock = async (url, options = {}) => {
      if (String(url).includes("/api/stk_push") && options.method === "POST") {
        const bodyParams = new URLSearchParams(String(options.body || ""));
        const phone = bodyParams.get("phone_number");
        return new Response(
          JSON.stringify({
            status: "success",
            checkout_id: `ws_CO_${phone}_adm`
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ status: "PENDING", mpesa_receipt_number: null }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    };

    const ctx = await startTestServer(
      { PAYMENT_PROVIDER: "printpay", PRINTPAY_API_KEY: "rk_test_key" },
      fetchMock
    );
    try {
      const admin = await registerTestUser(ctx.baseUrl, {
        email: "ledger-admin@example.com",
        password: "PasswordAdmin123",
        full_name: "Ledger Admin"
      });
      const op = await registerTestUser(ctx.baseUrl, {
        email: "ledger-op@example.com",
        password: "PasswordOp123",
        full_name: "Ledger Op"
      });

      const txAdmin = await fetch(`${ctx.baseUrl}/api/payments/stk-push`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: admin.cookie },
        body: JSON.stringify({ prompt_slot: 1, phone_number: "0712000111", amount: 150 })
      });
      assert.equal(txAdmin.status, 201);

      const txOp = await fetch(`${ctx.baseUrl}/api/payments/stk-push`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: op.cookie },
        body: JSON.stringify({ prompt_slot: 2, phone_number: "0712000222", amount: 300 })
      });
      assert.equal(txOp.status, 201);
      const opTx = await txOp.json();

      const cbRes = await fetch(`${ctx.baseUrl}/api/payments/callback?token=test-secret-token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          checkout_id: opTx.checkout_request_id,
          status: "SUCCESS",
          mpesa_receipt: "ADMINLEDGER01",
          amount: "300.00",
          phone: "254712000222",
          result_code: 0
        })
      });
      assert.equal(cbRes.status, 200);

      const allTxRes = await fetch(`${ctx.baseUrl}/api/admin/transactions`, {
        headers: { Cookie: admin.cookie }
      });
      assert.equal(allTxRes.status, 200);
      const allTxData = await allTxRes.json();
      assert.equal(allTxData.items.length, 2);

      const filteredTxRes = await fetch(`${ctx.baseUrl}/api/admin/transactions?userId=${op.user.id}`, {
        headers: { Cookie: admin.cookie }
      });
      assert.equal(filteredTxRes.status, 200);
      const filteredTxData = await filteredTxRes.json();
      assert.equal(filteredTxData.items.length, 1);
      assert.equal(filteredTxData.items[0].user_email, "ledger-op@example.com");
      assert.equal(filteredTxData.items[0].mpesa_receipt_number, "ADMINLEDGER01");

      const exportRes = await fetch(`${ctx.baseUrl}/api/admin/transactions/export`, {
        headers: { Cookie: admin.cookie }
      });
      assert.equal(exportRes.status, 200);
      const csv = await exportRes.text();
      assert.match(csv, /user_name,user_email/);
      assert.match(csv, /ledger-admin@example\.com/);
      assert.match(csv, /ledger-op@example\.com/);
      assert.match(csv, /ADMINLEDGER01/);

      const cbLogsRes = await fetch(`${ctx.baseUrl}/api/admin/callbacks`, {
        headers: { Cookie: admin.cookie }
      });
      assert.equal(cbLogsRes.status, 200);
      const cbLogsData = await cbLogsRes.json();
      assert.equal(cbLogsData.logs.length, 1);
      assert.equal(cbLogsData.logs[0].checkout_request_id, opTx.checkout_request_id);
      assert.equal(cbLogsData.logs[0].outcome, "APPLIED");
    } finally {
      await ctx.close();
    }
  });

  it("bootstraps env-configured admin, disables public first-user claim, preserves rotated password, and promotes suspended match", async () => {
    const ctx = await startTestServer({
      ADMIN_EMAIL: "env-admin@example.com",
      ADMIN_PASSWORD: "EnvAdminPass123",
      ADMIN_NAME: "Env Admin"
    });
    try {
      const seed1 = await bootstrapAdminFromEnv({ config: ctx.config, repo: ctx.repo });
      assert.equal(seed1.action, "created");
      assert.equal(seed1.user.email, "env-admin@example.com");
      assert.equal(seed1.user.role, "admin");
      assert.equal(seed1.user.is_active, true);

      const adminLogin = await fetch(`${ctx.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "env-admin@example.com", password: "EnvAdminPass123" })
      });
      assert.equal(adminLogin.status, 200);
      const adminCookie = extractSessionCookie(adminLogin);

      const overviewRes = await fetch(`${ctx.baseUrl}/api/admin/overview`, {
        headers: { Cookie: adminCookie }
      });
      assert.equal(overviewRes.status, 200);

      // Even on a fresh DB (or alongside env admin), public signup stays a non-admin user when ADMIN_EMAIL is set
      const pubCtx = await startTestServer({
        ADMIN_EMAIL: "env-admin@example.com",
        ADMIN_PASSWORD: "EnvAdminPass123"
      });
      try {
        const publicFirst = await registerTestUser(pubCtx.baseUrl, {
          email: "public-first@example.com",
          password: "PublicUser123",
          full_name: "Public First"
        });
        assert.equal(publicFirst.user.role, "user");
      } finally {
        await pubCtx.close();
      }

      // Rotate password via profile UI endpoint
      const pwRes = await fetch(`${ctx.baseUrl}/api/profile/password`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({
          current_password: "EnvAdminPass123",
          new_password: "RotatedAdminPass456"
        })
      });
      assert.equal(pwRes.status, 200);

      // Calling bootstrap again does NOT overwrite rotated password
      const seed2 = await bootstrapAdminFromEnv({ config: ctx.config, repo: ctx.repo });
      assert.equal(seed2.action, "unchanged");

      const rotatedLogin = await fetch(`${ctx.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "env-admin@example.com", password: "RotatedAdminPass456" })
      });
      assert.equal(rotatedLogin.status, 200);

      const oldPwLogin = await fetch(`${ctx.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "env-admin@example.com", password: "EnvAdminPass123" })
      });
      assert.equal(oldPwLogin.status, 401);

      // Existing suspended non-admin matching ADMIN_EMAIL gets promoted and reactivated
      const promoCtx = await startTestServer({
        ADMIN_EMAIL: "promo@example.com",
        ADMIN_PASSWORD: "PromoPassword123"
      });
      try {
        const u = await registerTestUser(promoCtx.baseUrl, {
          email: "promo@example.com",
          password: "PromoPassword123",
          full_name: "Existing User"
        });
        assert.equal(u.user.role, "user");
        await promoCtx.repo.updateUserAdminFields(u.user.id, { role: "user", is_active: false });

        const seedPromo = await bootstrapAdminFromEnv({ config: promoCtx.config, repo: promoCtx.repo });
        assert.equal(seedPromo.action, "promoted");
        assert.equal(seedPromo.user.role, "admin");
        assert.equal(seedPromo.user.is_active, true);
      } finally {
        await promoCtx.close();
      }
    } finally {
      await ctx.close();
    }
  });
});

describe("Vercel serverless proxy trust and scheduled reconciliation", () => {
  it("respects X-Forwarded-Proto=https via trust proxy for Secure session cookies", async () => {
    const ctx = await startTestServer();
    try {
      const regRes = await fetch(`${ctx.baseUrl}/api/auth/register`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-Proto": "https"
        },
        body: JSON.stringify({
          email: "proxy-test@example.com",
          password: "ProxyPassword123",
          full_name: "Proxy Tester"
        })
      });
      assert.equal(regRes.status, 201);
      const setCookie = regRes.headers.get("set-cookie") || "";
      assert.match(setCookie, /;\s*Secure\b/);
    } finally {
      await ctx.close();
    }
  });

  it("protects /api/internal/reconcile with CRON_SECRET and reconciles stale PENDING transactions", async () => {
    const mockCtx = await startTestServer();
    try {
      const missingAuth = await fetch(`${mockCtx.baseUrl}/api/internal/reconcile`, {
        method: "POST"
      });
      assert.equal(missingAuth.status, 401);

      const wrongAuth = await fetch(`${mockCtx.baseUrl}/api/internal/reconcile`, {
        method: "POST",
        headers: { Authorization: "Bearer wrong-secret" }
      });
      assert.equal(wrongAuth.status, 401);

      const mockSkipped = await fetch(`${mockCtx.baseUrl}/api/internal/reconcile`, {
        method: "POST",
        headers: { Authorization: "Bearer test-cron-secret-1234" }
      });
      assert.equal(mockSkipped.status, 200);
      const mockBody = await mockSkipped.json();
      assert.equal(mockBody.ok, true);
      assert.equal(mockBody.skipped, true);
    } finally {
      await mockCtx.close();
    }

    // Fail closed when CRON_SECRET is unset
    const unsetSecretCtx = await startTestServer({ CRON_SECRET: "" });
    try {
      const res = await fetch(`${unsetSecretCtx.baseUrl}/api/internal/reconcile`, {
        method: "POST"
      });
      assert.equal(res.status, 401);
    } finally {
      await unsetSecretCtx.close();
    }

    // Gateway mode reconciles stale PENDING prompt (>60s old) to SUCCESS with receipt
    const fetchMock = async (url) => {
      assert.match(String(url), /check_status=ws_CO_STALE_RECON_1/);
      return new Response(
        JSON.stringify({
          id: "555",
          status: "SUCCESS",
          phone_number: "254712345678",
          amount: "200.00",
          mpesa_receipt_number: "RECON99XYZ"
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const liveCtx = await startTestServer(
      { PAYMENT_PROVIDER: "printpay", PRINTPAY_API_KEY: "rk_test_key" },
      fetchMock
    );
    try {
      const user = await registerTestUser(liveCtx.baseUrl, {
        email: "recon@example.com",
        password: "ReconPassword123",
        full_name: "Recon Operator"
      });

      const staleIso = new Date(Date.now() - 5 * 60_000).toISOString();
      const txId = "11111111-1111-4111-8111-111111111111";
      await liveCtx.repo.createTransaction({
        id: txId,
        user_id: user.user.id,
        slot_label: "Prompt 1",
        phone_number: "254712345678",
        amount: 200,
        status: "PENDING",
        checkout_request_id: "ws_CO_STALE_RECON_1",
        created_at: staleIso
      });

      const reconRes = await fetch(`${liveCtx.baseUrl}/api/internal/reconcile`, {
        method: "POST",
        headers: { Authorization: "Bearer test-cron-secret-1234" }
      });
      assert.equal(reconRes.status, 200);
      const reconBody = await reconRes.json();
      assert.equal(reconBody.ok, true);
      assert.equal(reconBody.checked, 1);
      assert.equal(reconBody.updated, 1);

      const updatedTx = await liveCtx.repo.findById(txId);
      assert.equal(updatedTx.status, "SUCCESS");
      assert.equal(updatedTx.mpesa_receipt_number, "RECON99XYZ");
    } finally {
      await liveCtx.close();
    }
  });
});

describe("Security, SSE streaming, date filtering, receipts, shift summary, and audit log", () => {
  it("supports TOTP 2FA setup, verify, login challenge, and disable plus active session revocation", async () => {
    const secret = generateTotpSecret();
    const fixedNow = 1796290000000;
    const validCode = generateTotpCode(secret, fixedNow);
    assert.equal(verifyTotpCode(secret, validCode, { timeMs: fixedNow }), true);
    assert.equal(verifyTotpCode(secret, "000000", { timeMs: fixedNow }), false);

    const ctx = await startTestServer();
    try {
      const reg = await registerTestUser(ctx.baseUrl, {
        email: "2fa-user@example.com",
        password: "PasswordTwoFA123",
        full_name: "TwoFA User"
      });

      const setupRes = await fetch(`${ctx.baseUrl}/api/profile/2fa/setup`, {
        method: "POST",
        headers: { Cookie: reg.cookie }
      });
      assert.equal(setupRes.status, 200);
      const setupData = await setupRes.json();
      assert.ok(setupData.secret);
      assert.match(setupData.otpauth_uri, /^otpauth:\/\/totp\//);

      const code = generateTotpCode(setupData.secret);
      const verifyRes = await fetch(`${ctx.baseUrl}/api/profile/2fa/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: reg.cookie },
        body: JSON.stringify({ code })
      });
      assert.equal(verifyRes.status, 200);
      assert.equal((await verifyRes.json()).user.totp_enabled, true);

      // Login step 1 without code returns requires_totp=true without setting session cookie
      const loginStep1 = await fetch(`${ctx.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "2fa-user@example.com", password: "PasswordTwoFA123" })
      });
      assert.equal(loginStep1.status, 200);
      const step1Data = await loginStep1.json();
      assert.equal(step1Data.requires_totp, true);
      assert.equal(extractSessionCookie(loginStep1), "");

      // Login step 2 with valid code issues a second active session
      const loginStep2 = await fetch(`${ctx.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "2fa-user@example.com",
          password: "PasswordTwoFA123",
          totp_code: generateTotpCode(setupData.secret)
        })
      });
      assert.equal(loginStep2.status, 200);
      const secondCookie = extractSessionCookie(loginStep2);
      assert.ok(secondCookie);

      // List active sessions & revoke the non-current session
      const sessRes = await fetch(`${ctx.baseUrl}/api/profile/sessions`, {
        headers: { Cookie: secondCookie }
      });
      assert.equal(sessRes.status, 200);
      const sessData = await sessRes.json();
      assert.equal(sessData.sessions.length, 2);
      const otherSession = sessData.sessions.find((s) => !s.is_current);
      assert.ok(otherSession);

      const revokeRes = await fetch(`${ctx.baseUrl}/api/profile/sessions/${otherSession.id}`, {
        method: "DELETE",
        headers: { Cookie: secondCookie }
      });
      assert.equal(revokeRes.status, 200);
      assert.equal((await fetch(`${ctx.baseUrl}/api/auth/me`, { headers: { Cookie: reg.cookie } })).status, 401);

      // Disable 2FA
      const disableRes = await fetch(`${ctx.baseUrl}/api/profile/2fa/disable`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: secondCookie },
        body: JSON.stringify({
          current_password: "PasswordTwoFA123",
          code: generateTotpCode(setupData.secret)
        })
      });
      assert.equal(disableRes.status, 200);
      assert.equal((await disableRes.json()).user.totp_enabled, false);
    } finally {
      await ctx.close();
    }
  });

  it("persists reference, filters by date range, exports reference CSV, and reports shift summary + audit logs", async () => {
    const ctx = await startTestServer();
    try {
      const admin = await registerTestUser(ctx.baseUrl, {
        email: "shift-admin@example.com",
        password: "PasswordAdmin123",
        full_name: "Shift Admin",
        business_name: "Main Till"
      });
      const cashierRes = await fetch(`${ctx.baseUrl}/api/admin/users`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: admin.cookie },
        body: JSON.stringify({
          email: "cashier-shift@example.com",
          password: "PasswordCashier123",
          full_name: "Cashier Shift",
          business_name: "Desk 2"
        })
      });
      assert.equal(cashierRes.status, 201);
      const cashierId = (await cashierRes.json()).user.id;

      // Verify X-Request-Id header is attached
      assert.ok(cashierRes.headers.get("x-request-id"));

      // Insert one older transaction and one today with reference
      const todayYmd = new Date().toISOString().slice(0, 10);
      const oldIso = "2024-01-10T10:00:00.000Z";
      await ctx.repo.createTransaction({
        id: "22222222-2222-4222-8222-222222222222",
        user_id: admin.user.id,
        slot_label: "Prompt 1",
        reference: "OLD-001",
        phone_number: "254712000101",
        amount: 500,
        status: "SUCCESS",
        mpesa_receipt_number: "OLDRECPT1",
        created_at: oldIso
      });

      const pushRes = await fetch(`${ctx.baseUrl}/api/payments/stk-push`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: admin.cookie },
        body: JSON.stringify({
          phone_number: "0712000202",
          amount: 750,
          slot_label: "Prompt 2",
          reference: "INV-900"
        })
      });
      assert.equal(pushRes.status, 201);
      const pushData = await pushRes.json();
      assert.equal(pushData.reference, "INV-900");

      await fetch(`${ctx.baseUrl}/api/payments/${pushData.transaction_id}/simulate`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: admin.cookie },
        body: JSON.stringify({ outcome: "SUCCESS" })
      });

      // Date-filtered operator query excludes 2024 row
      const todayRes = await fetch(
        `${ctx.baseUrl}/api/payments?from=${todayYmd}&to=${todayYmd}&q=INV-900`,
        { headers: { Cookie: admin.cookie } }
      );
      assert.equal(todayRes.status, 200);
      const todayData = await todayRes.json();
      assert.equal(todayData.total, 1);
      assert.equal(todayData.items[0].reference, "INV-900");
      assert.equal(todayData.summary.total_collected, 750);

      // CSV includes reference column
      const csvRes = await fetch(`${ctx.baseUrl}/api/payments/export?from=${todayYmd}&to=${todayYmd}`, {
        headers: { Cookie: admin.cookie }
      });
      const csv = await csvRes.text();
      assert.match(csv, /checkout_request_id,reference/);
      assert.match(csv, /INV-900/);

      // Shift summary reflects today only
      const shiftRes = await fetch(
        `${ctx.baseUrl}/api/admin/shift-summary?from=${todayYmd}&to=${todayYmd}`,
        { headers: { Cookie: admin.cookie } }
      );
      assert.equal(shiftRes.status, 200);
      const shiftData = await shiftRes.json();
      assert.equal(shiftData.totals.total_collected, 750);
      assert.ok(shiftData.operators.some((o) => o.user_id === cashierId && o.tx_count === 0));

      // Audit logs captured create_user + export_csv
      await fetch(`${ctx.baseUrl}/api/admin/transactions/export`, {
        headers: { Cookie: admin.cookie }
      });
      const auditRes = await fetch(`${ctx.baseUrl}/api/admin/audit-logs`, {
        headers: { Cookie: admin.cookie }
      });
      assert.equal(auditRes.status, 200);
      const auditData = await auditRes.json();
      assert.ok(auditData.logs.some((l) => l.action === "create_user" && l.target_email === "cashier-shift@example.com"));
      assert.ok(auditData.logs.some((l) => l.action === "export_csv"));
    } finally {
      await ctx.close();
    }
  });

  it("streams real-time transaction status via SSE and prunes expired sessions + forwards custom API key on reconcile", async () => {
    const seenHeaders = [];
    const fetchMock = async (_url, options = {}) => {
      seenHeaders.push(options.headers || {});
      return new Response(
        JSON.stringify({
          status: "SUCCESS",
          phone_number: "254712345678",
          amount: "350.00",
          mpesa_receipt_number: "CUSTKEY99"
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const ctx = await startTestServer({}, fetchMock);
    try {
      const user = await registerTestUser(ctx.baseUrl, {
        email: "sse-user@example.com",
        password: "PasswordSSE123",
        full_name: "SSE Operator"
      });

      // Set custom API key for user
      await fetch(`${ctx.baseUrl}/api/profile/gateway-key`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Cookie: user.cookie },
        body: JSON.stringify({ api_key: "rk_custom_operator_secret_key" })
      });

      const pushRes = await fetch(`${ctx.baseUrl}/api/payments/stk-push`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: user.cookie },
        body: JSON.stringify({ phone_number: "0712345678", amount: 120, slot_label: "Prompt 1" })
      });
      const txId = (await pushRes.json()).transaction_id;

      // Connect SSE stream and simulate completion shortly after
      const ssePromise = fetch(`${ctx.baseUrl}/api/payments/${txId}/events`, {
        headers: { Cookie: user.cookie }
      }).then(async (res) => {
        assert.equal(res.status, 200);
        assert.match(res.headers.get("content-type") || "", /text\/event-stream/);
        return res.text();
      });

      setTimeout(async () => {
        await fetch(`${ctx.baseUrl}/api/payments/${txId}/simulate`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: user.cookie },
          body: JSON.stringify({ outcome: "SUCCESS" })
        });
      }, 60);

      const sseBody = await ssePromise;
      assert.match(sseBody, /event: status/);
      assert.match(sseBody, /"status":"SUCCESS"/);

      // Expired session pruning + custom API key forwarding on reconcile
      await ctx.repo.createSession({
        id: "33333333-3333-4333-8333-333333333333",
        user_id: user.user.id,
        token_hash: "expired-hash-test",
        expires_at: "2020-01-01T00:00:00.000Z"
      });

      const staleTxId = "44444444-4444-4444-8444-444444444444";
      await ctx.repo.createTransaction({
        id: staleTxId,
        user_id: user.user.id,
        slot_label: "Prompt 1",
        phone_number: "254712345678",
        amount: 350,
        status: "PENDING",
        checkout_request_id: "ws_CO_CUSTOM_RECON",
        created_at: new Date(Date.now() - 120_000).toISOString()
      });

      const liveGateway = createGateway(
        loadConfig({
          DATABASE_URL: "",
          PAYMENT_PROVIDER: "printpay",
          PRINTPAY_API_KEY: "rk_platform_fallback"
        }),
        fetchMock
      );

      const reconSummary = await reconcileStalePending({
        repo: ctx.repo,
        gateway: liveGateway,
        config: ctx.config
      });
      assert.equal(reconSummary.prunedSessions, 1);
      assert.equal(reconSummary.updated, 1);
      assert.equal(seenHeaders[0]["X-Api-Key"], "rk_custom_operator_secret_key");
    } finally {
      await ctx.close();
    }
  });

  it("supports UpstashRateLimitStore pipeline and falls back cleanly on network errors", async () => {
    let calls = 0;
    const okStore = new UpstashRateLimitStore({
      url: "https://example-upstash.upstash.io",
      token: "upstash-token",
      fetchImpl: async () => {
        calls += 1;
        return new Response(
          JSON.stringify([{ result: 3 }, { result: 45_000 }]),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    });
    okStore.init({ windowMs: 60_000 });
    const hit = await okStore.increment("127.0.0.1");
    assert.equal(calls, 1);
    assert.equal(hit.totalHits, 3);

    const errStore = new UpstashRateLimitStore({
      url: "https://example-upstash.upstash.io",
      token: "upstash-token",
      fetchImpl: async () => {
        throw new Error("Network unreachable");
      }
    });
    errStore.init({ windowMs: 60_000 });
    const fb1 = await errStore.increment("127.0.0.1");
    const fb2 = await errStore.increment("127.0.0.1");
    assert.equal(fb1.totalHits, 1);
    assert.equal(fb2.totalHits, 2);
  });
});
