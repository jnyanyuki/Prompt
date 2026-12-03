import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import pg from "pg";
import { sanitizeMpesaReceipt, TERMINAL_STATUSES } from "./validation.js";

const { Pool, Client } = pg;

const VALID_FILTER_STATUSES = new Set([
  "ALL",
  "PENDING",
  "SUCCESS",
  "FAILED",
  "CANCELLED",
  "TIMED_OUT"
]);

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function normalizeTxRow(row) {
  if (!row) return null;
  return {
    ...row,
    amount: Number(row.amount),
    attempt_number: Number(row.attempt_number || 1),
    created_at:
      row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updated_at:
      row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at
  };
}

/**
 * Create an async repository backed by PostgreSQL when DATABASE_URL / DATABASE_URL_POOLED
 * is configured, or SQLite (node:sqlite) otherwise.
 */
export function createRepository(configOrDbPath = "./data/payments.db") {
  const opts =
    typeof configOrDbPath === "string"
      ? { dbPath: configOrDbPath, databaseUrl: "", databaseUrlPooled: "" }
      : configOrDbPath || {};

  const runtimeConnStr = String(opts.databaseUrlPooled || opts.databaseUrl || "").trim();
  const ddlConnStr = String(opts.databaseUrl || opts.databaseUrlPooled || "").trim();
  const pgPoolMax = Number(opts.pgPoolMax || (process.env.VERCEL ? 5 : 10));

  if (runtimeConnStr) {
    return createPostgresRepository({ runtimeConnStr, ddlConnStr, pgPoolMax });
  }

  return createSqliteRepository(opts.dbPath || "./data/payments.db");
}

function createPostgresRepository({ runtimeConnStr, ddlConnStr, pgPoolMax = 10 }) {
  const pool = new Pool({
    connectionString: runtimeConnStr,
    max: Math.max(1, pgPoolMax),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000
  });

  function buildPgFilterWhere(status, q, userId = null, { from = "", to = "" } = {}) {
    const clauses = [];
    const params = [];

    if (userId) {
      params.push(userId);
      clauses.push(`user_id = $${params.length}`);
    }

    if (from) {
      params.push(from);
      clauses.push(`created_at >= $${params.length}::timestamptz`);
    }
    if (to) {
      params.push(to);
      clauses.push(`created_at <= $${params.length}::timestamptz`);
    }

    const normalizedStatus = String(status || "ALL").toUpperCase();
    if (VALID_FILTER_STATUSES.has(normalizedStatus) && normalizedStatus !== "ALL") {
      params.push(normalizedStatus);
      clauses.push(`status = $${params.length}`);
    }

    const search = String(q || "").trim();
    if (search) {
      params.push(`%${search}%`);
      const idx = params.length;
      clauses.push(
        `(phone_number ILIKE $${idx} OR COALESCE(mpesa_receipt_number, '') ILIKE $${idx} OR COALESCE(slot_label, '') ILIKE $${idx} OR COALESCE(reference, '') ILIKE $${idx})`
      );
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    return { whereSql, params };
  }

  return {
    dialect: "postgres",

    async init() {
      const client = new Client({
        connectionString: ddlConnStr,
        connectionTimeoutMillis: 10_000
      });
      await client.connect();
      try {
        await client.query(`
          CREATE TABLE IF NOT EXISTS users (
            id UUID PRIMARY KEY,
            email VARCHAR(160) NOT NULL UNIQUE,
            password_hash TEXT NOT NULL,
            full_name VARCHAR(120) NOT NULL,
            business_name VARCHAR(120),
            phone_number VARCHAR(20),
            role VARCHAR(16) NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
            is_active BOOLEAN NOT NULL DEFAULT TRUE,
            prompt_labels_json TEXT NOT NULL DEFAULT '["Prompt 1","Prompt 2","Prompt 3"]',
            gateway_api_key_enc TEXT,
            gateway_key_last4 VARCHAR(8),
            totp_secret_enc TEXT,
            totp_enabled BOOLEAN NOT NULL DEFAULT FALSE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );

          ALTER TABLE users ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;
          ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_secret_enc TEXT;
          ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_enabled BOOLEAN NOT NULL DEFAULT FALSE;

          CREATE TABLE IF NOT EXISTS user_sessions (
            id UUID PRIMARY KEY,
            user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            token_hash VARCHAR(64) NOT NULL UNIQUE,
            user_agent VARCHAR(256),
            ip_address VARCHAR(64),
            expires_at TIMESTAMPTZ NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );

          CREATE INDEX IF NOT EXISTS idx_sessions_user_id
            ON user_sessions (user_id);
          CREATE INDEX IF NOT EXISTS idx_sessions_expires
            ON user_sessions (expires_at);

          CREATE TABLE IF NOT EXISTS transactions (
            id UUID PRIMARY KEY,
            user_id UUID REFERENCES users(id) ON DELETE SET NULL,
            idempotency_key VARCHAR(128) UNIQUE,
            attempt_group_id UUID,
            attempt_number INTEGER NOT NULL DEFAULT 1,
            slot_label VARCHAR(24),
            reference VARCHAR(64),
            phone_number VARCHAR(20) NOT NULL,
            amount INTEGER NOT NULL CHECK (amount > 0),
            status VARCHAR(20) NOT NULL CHECK (status IN ('PENDING','SUCCESS','FAILED','CANCELLED','TIMED_OUT')),
            merchant_request_id VARCHAR(128),
            checkout_request_id VARCHAR(128) UNIQUE,
            mpesa_receipt_number VARCHAR(64),
            result_code VARCHAR(32),
            result_desc TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );

          ALTER TABLE transactions ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id) ON DELETE SET NULL;
          ALTER TABLE transactions ADD COLUMN IF NOT EXISTS attempt_group_id UUID;
          ALTER TABLE transactions ADD COLUMN IF NOT EXISTS attempt_number INTEGER NOT NULL DEFAULT 1;
          ALTER TABLE transactions ADD COLUMN IF NOT EXISTS reference VARCHAR(64);

          CREATE INDEX IF NOT EXISTS idx_tx_user_created
            ON transactions (user_id, created_at DESC);
          CREATE INDEX IF NOT EXISTS idx_tx_user_status_created
            ON transactions (user_id, status, created_at DESC);
          CREATE INDEX IF NOT EXISTS idx_tx_status_created
            ON transactions (status, created_at DESC);
          CREATE INDEX IF NOT EXISTS idx_tx_phone
            ON transactions (phone_number);
          CREATE INDEX IF NOT EXISTS idx_tx_phone_pending
            ON transactions (phone_number, status, created_at DESC);
          CREATE INDEX IF NOT EXISTS idx_tx_attempt_group
            ON transactions (attempt_group_id);
          CREATE INDEX IF NOT EXISTS idx_tx_receipt
            ON transactions (mpesa_receipt_number);

          CREATE TABLE IF NOT EXISTS callback_logs (
            id BIGSERIAL PRIMARY KEY,
            transaction_id UUID REFERENCES transactions(id) ON DELETE SET NULL,
            checkout_request_id VARCHAR(128) NOT NULL,
            payload_hash VARCHAR(64) NOT NULL UNIQUE,
            source_ip VARCHAR(64),
            raw_payload JSONB NOT NULL,
            outcome VARCHAR(24) NOT NULL CHECK (outcome IN ('APPLIED', 'IGNORED_TERMINAL', 'UNMATCHED')),
            received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );

          CREATE INDEX IF NOT EXISTS idx_cb_checkout
            ON callback_logs (checkout_request_id);

          CREATE TABLE IF NOT EXISTS admin_audit_logs (
            id BIGSERIAL PRIMARY KEY,
            actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
            actor_email VARCHAR(160),
            action VARCHAR(64) NOT NULL,
            target_user_id UUID,
            target_email VARCHAR(160),
            details TEXT,
            ip_address VARCHAR(64),
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );

          CREATE INDEX IF NOT EXISTS idx_audit_created
            ON admin_audit_logs (created_at DESC);

          UPDATE transactions
          SET result_desc = COALESCE(NULLIF(mpesa_receipt_number, ''), result_desc),
              mpesa_receipt_number = NULL,
              updated_at = NOW()
          WHERE mpesa_receipt_number IS NOT NULL
            AND mpesa_receipt_number !~ '^[A-Za-z0-9]{8,20}$';
        `);

        try {
          await client.query(`
            CREATE EXTENSION IF NOT EXISTS pg_trgm;
            CREATE INDEX IF NOT EXISTS idx_tx_phone_trgm
              ON transactions USING GIN (phone_number gin_trgm_ops);
            CREATE INDEX IF NOT EXISTS idx_tx_receipt_trgm
              ON transactions USING GIN (mpesa_receipt_number gin_trgm_ops);
          `);
        } catch {
          // pg_trgm may not be available on restricted Postgres roles
        }
      } finally {
        await client.end();
      }
    },

    async ping() {
      await pool.query("SELECT 1");
      return true;
    },

    async findByIdempotencyKey(key) {
      if (!key) return null;
      const { rows } = await pool.query(
        `SELECT * FROM transactions WHERE idempotency_key = $1`,
        [key]
      );
      return normalizeTxRow(rows[0]);
    },

    async findById(id, userId = null) {
      if (!UUID_REGEX.test(String(id || ""))) return null;
      if (userId) {
        if (!UUID_REGEX.test(String(userId))) return null;
        const { rows } = await pool.query(
          `SELECT * FROM transactions WHERE id = $1 AND user_id = $2`,
          [id, userId]
        );
        return normalizeTxRow(rows[0]);
      }
      const { rows } = await pool.query(`SELECT * FROM transactions WHERE id = $1`, [id]);
      return normalizeTxRow(rows[0]);
    },

    async countUsers() {
      const { rows } = await pool.query(`SELECT COUNT(*) AS cnt FROM users`);
      return Number(rows[0]?.cnt || 0);
    },

    async createUser({
      id,
      email,
      password_hash,
      full_name,
      business_name = null,
      phone_number = null,
      role = "user",
      prompt_labels_json = '["Prompt 1","Prompt 2","Prompt 3"]'
    }) {
      const { rows } = await pool.query(
        `INSERT INTO users (
          id, email, password_hash, full_name, business_name, phone_number, role, prompt_labels_json
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        RETURNING *`,
        [
          id,
          String(email).toLowerCase(),
          password_hash,
          full_name,
          business_name || null,
          phone_number || null,
          role,
          prompt_labels_json
        ]
      );
      return rows[0] || null;
    },

    async claimUnassignedTransactions(userId) {
      if (!UUID_REGEX.test(String(userId || ""))) return 0;
      const res = await pool.query(
        `UPDATE transactions SET user_id = $1 WHERE user_id IS NULL`,
        [userId]
      );
      return Number(res.rowCount || 0);
    },

    async findUserByEmail(email) {
      if (!email) return null;
      const { rows } = await pool.query(`SELECT * FROM users WHERE email = $1`, [
        String(email).trim().toLowerCase()
      ]);
      return rows[0] || null;
    },

    async findUserById(id) {
      if (!UUID_REGEX.test(String(id || ""))) return null;
      const { rows } = await pool.query(`SELECT * FROM users WHERE id = $1`, [id]);
      return rows[0] || null;
    },

    async updateUserProfile(id, { full_name, business_name, phone_number, prompt_labels_json }) {
      const { rows } = await pool.query(
        `UPDATE users
         SET full_name = $1,
             business_name = $2,
             phone_number = $3,
             prompt_labels_json = $4,
             updated_at = NOW()
         WHERE id = $5
         RETURNING *`,
        [full_name, business_name || null, phone_number || null, prompt_labels_json, id]
      );
      return rows[0] || null;
    },

    async updateUserGatewayKey(id, { gateway_api_key_enc, gateway_key_last4 }) {
      const { rows } = await pool.query(
        `UPDATE users
         SET gateway_api_key_enc = $1,
             gateway_key_last4 = $2,
             updated_at = NOW()
         WHERE id = $3
         RETURNING *`,
        [gateway_api_key_enc || null, gateway_key_last4 || null, id]
      );
      return rows[0] || null;
    },

    async updateUserPassword(id, passwordHash) {
      await pool.query(
        `UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2`,
        [passwordHash, id]
      );
    },

    async updateUserTotp(id, { totp_secret_enc, totp_enabled }) {
      const { rows } = await pool.query(
        `UPDATE users
         SET totp_secret_enc = $1,
             totp_enabled = $2,
             updated_at = NOW()
         WHERE id = $3
         RETURNING *`,
        [totp_secret_enc ?? null, Boolean(totp_enabled), id]
      );
      return rows[0] || null;
    },

    async createSession({ id, user_id, token_hash, user_agent = null, ip_address = null, expires_at }) {
      await pool.query(
        `INSERT INTO user_sessions (id, user_id, token_hash, user_agent, ip_address, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz)`,
        [id, user_id, token_hash, user_agent || null, ip_address || null, expires_at]
      );
    },

    async listUserSessions(userId) {
      if (!UUID_REGEX.test(String(userId || ""))) return [];
      const { rows } = await pool.query(
        `SELECT id, user_agent, ip_address, expires_at, created_at
         FROM user_sessions
         WHERE user_id = $1 AND expires_at > NOW()
         ORDER BY created_at DESC`,
        [userId]
      );
      return rows.map((r) => ({
        id: r.id,
        user_agent: r.user_agent || "",
        ip_address: r.ip_address || "",
        expires_at: r.expires_at instanceof Date ? r.expires_at.toISOString() : r.expires_at,
        created_at: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at
      }));
    },

    async deleteUserSessionById(userId, sessionId) {
      if (!UUID_REGEX.test(String(userId || "")) || !UUID_REGEX.test(String(sessionId || ""))) {
        return false;
      }
      const res = await pool.query(
        `DELETE FROM user_sessions WHERE id = $1 AND user_id = $2`,
        [sessionId, userId]
      );
      return Number(res.rowCount || 0) > 0;
    },

    async deleteExpiredSessions(nowIso) {
      const res = await pool.query(
        `DELETE FROM user_sessions WHERE expires_at <= $1::timestamptz`,
        [nowIso || new Date().toISOString()]
      );
      return Number(res.rowCount || 0);
    },

    async findSessionWithUser(tokenHash) {
      if (!tokenHash) return null;
      const { rows } = await pool.query(
        `SELECT u.*, s.id AS session_id, s.expires_at AS session_expires_at
         FROM user_sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = $1`,
        [tokenHash]
      );
      return rows[0] || null;
    },

    async deleteSessionByTokenHash(tokenHash) {
      if (!tokenHash) return;
      await pool.query(`DELETE FROM user_sessions WHERE token_hash = $1`, [tokenHash]);
    },

    async deleteOtherUserSessions(userId, keepSessionId) {
      await pool.query(
        `DELETE FROM user_sessions WHERE user_id = $1 AND id <> $2`,
        [userId, keepSessionId]
      );
    },

    async deleteAllUserSessions(userId) {
      if (!UUID_REGEX.test(String(userId || ""))) return;
      await pool.query(`DELETE FROM user_sessions WHERE user_id = $1`, [userId]);
    },

    async countActiveAdmins() {
      const { rows } = await pool.query(
        `SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND is_active = TRUE`
      );
      return Number(rows[0]?.cnt || 0);
    },

    async updateUserAdminFields(id, { role, is_active }) {
      const { rows } = await pool.query(
        `UPDATE users
         SET role = COALESCE($1, role),
             is_active = COALESCE($2, is_active),
             updated_at = NOW()
         WHERE id = $3
         RETURNING *`,
        [role ?? null, typeof is_active === "boolean" ? is_active : null, id]
      );
      return rows[0] || null;
    },

    async getAdminOverview(todayStartIso) {
      const [userRes, txRes] = await Promise.all([
        pool.query(`
          SELECT
            COUNT(*) AS total_users,
            COALESCE(SUM(CASE WHEN is_active = TRUE THEN 1 ELSE 0 END), 0) AS active_users,
            COALESCE(SUM(CASE WHEN role = 'admin' AND is_active = TRUE THEN 1 ELSE 0 END), 0) AS admin_count
          FROM users
        `),
        pool.query(
          `SELECT
            COUNT(*) AS total_transactions,
            COALESCE(SUM(CASE WHEN status = 'SUCCESS' THEN 1 ELSE 0 END), 0) AS success_count,
            COALESCE(SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END), 0) AS pending_count,
            COALESCE(SUM(CASE WHEN status IN ('FAILED', 'CANCELLED', 'TIMED_OUT') THEN 1 ELSE 0 END), 0) AS failed_count,
            COALESCE(SUM(CASE WHEN status = 'SUCCESS' THEN amount ELSE 0 END), 0) AS total_collected,
            COALESCE(SUM(CASE WHEN created_at >= $1::timestamptz THEN 1 ELSE 0 END), 0) AS today_count,
            COALESCE(SUM(CASE WHEN status = 'SUCCESS' AND created_at >= $1::timestamptz THEN amount ELSE 0 END), 0) AS today_collected
           FROM transactions`,
          [todayStartIso]
        )
      ]);
      const u = userRes.rows[0] || {};
      const t = txRes.rows[0] || {};
      return {
        total_users: Number(u.total_users || 0),
        active_users: Number(u.active_users || 0),
        admin_count: Number(u.admin_count || 0),
        total_transactions: Number(t.total_transactions || 0),
        success_count: Number(t.success_count || 0),
        pending_count: Number(t.pending_count || 0),
        failed_count: Number(t.failed_count || 0),
        total_collected: Number(t.total_collected || 0),
        today_count: Number(t.today_count || 0),
        today_collected: Number(t.today_collected || 0)
      };
    },

    async listUsersWithStats({ q = "" } = {}) {
      const search = String(q || "").trim();
      const params = [];
      let whereSql = "";
      if (search) {
        params.push(`%${search}%`);
        whereSql = `WHERE u.full_name ILIKE $1 OR u.email ILIKE $1 OR COALESCE(u.business_name, '') ILIKE $1`;
      }
      const { rows } = await pool.query(
        `SELECT
          u.*,
          COUNT(t.id) AS tx_count,
          COALESCE(SUM(CASE WHEN t.status = 'SUCCESS' THEN 1 ELSE 0 END), 0) AS success_count,
          COALESCE(SUM(CASE WHEN t.status = 'SUCCESS' THEN t.amount ELSE 0 END), 0) AS total_collected
         FROM users u
         LEFT JOIN transactions t ON t.user_id = u.id
         ${whereSql}
         GROUP BY u.id
         ORDER BY u.created_at ASC`,
        params
      );
      return rows.map((r) => ({
        ...r,
        tx_count: Number(r.tx_count || 0),
        success_count: Number(r.success_count || 0),
        total_collected: Number(r.total_collected || 0)
      }));
    },

    async getUserStats(userId) {
      if (!UUID_REGEX.test(String(userId || ""))) {
        return {
          total_count: 0,
          success_count: 0,
          pending_count: 0,
          failed_count: 0,
          total_collected: 0
        };
      }
      const { rows } = await pool.query(
        `SELECT
          COUNT(*) AS total_count,
          COALESCE(SUM(CASE WHEN status = 'SUCCESS' THEN 1 ELSE 0 END), 0) AS success_count,
          COALESCE(SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END), 0) AS pending_count,
          COALESCE(SUM(CASE WHEN status IN ('FAILED', 'CANCELLED', 'TIMED_OUT') THEN 1 ELSE 0 END), 0) AS failed_count,
          COALESCE(SUM(CASE WHEN status = 'SUCCESS' THEN amount ELSE 0 END), 0) AS total_collected
         FROM transactions
         WHERE user_id = $1`,
        [userId]
      );
      const s = rows[0] || {};
      return {
        total_count: Number(s.total_count || 0),
        success_count: Number(s.success_count || 0),
        pending_count: Number(s.pending_count || 0),
        failed_count: Number(s.failed_count || 0),
        total_collected: Number(s.total_collected || 0)
      };
    },

    async findByCheckoutRequestId(checkoutRequestId) {
      if (!checkoutRequestId) return null;
      const { rows } = await pool.query(
        `SELECT * FROM transactions WHERE checkout_request_id = $1`,
        [checkoutRequestId]
      );
      return normalizeTxRow(rows[0]);
    },

    async createTransaction(tx) {
      const now = tx.created_at || new Date().toISOString();
      const attemptGroupId = tx.attempt_group_id || tx.id;
      const attemptNumber = Number(tx.attempt_number || 1);
      const { rows } = await pool.query(
        `INSERT INTO transactions (
          id, user_id, idempotency_key, attempt_group_id, attempt_number, slot_label, reference, phone_number, amount, status,
          merchant_request_id, checkout_request_id, mpesa_receipt_number,
          result_code, result_desc, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
        RETURNING *`,
        [
          tx.id,
          tx.user_id || null,
          tx.idempotency_key || null,
          attemptGroupId,
          attemptNumber,
          tx.slot_label || null,
          tx.reference || null,
          tx.phone_number,
          tx.amount,
          tx.status,
          tx.merchant_request_id || null,
          tx.checkout_request_id || null,
          tx.mpesa_receipt_number || null,
          tx.result_code || null,
          tx.result_desc || null,
          now,
          tx.updated_at || now
        ]
      );
      return normalizeTxRow(rows[0]);
    },

    async findActivePendingByPhone(phoneNumber, sinceIso) {
      const { rows } = await pool.query(
        `SELECT * FROM transactions
         WHERE phone_number = $1
           AND status = 'PENDING'
           AND created_at >= $2::timestamptz
         ORDER BY created_at DESC
         LIMIT 1`,
        [phoneNumber, sinceIso]
      );
      return normalizeTxRow(rows[0]);
    },

    async findSucceededInAttemptGroup(attemptGroupId, userId = null) {
      if (!UUID_REGEX.test(String(attemptGroupId || ""))) return null;
      if (userId) {
        if (!UUID_REGEX.test(String(userId))) return null;
        const { rows } = await pool.query(
          `SELECT * FROM transactions
           WHERE attempt_group_id = $1
             AND user_id = $2
             AND status = 'SUCCESS'
           ORDER BY created_at DESC
           LIMIT 1`,
          [attemptGroupId, userId]
        );
        return normalizeTxRow(rows[0]);
      }
      const { rows } = await pool.query(
        `SELECT * FROM transactions
         WHERE attempt_group_id = $1
           AND status = 'SUCCESS'
         ORDER BY created_at DESC
         LIMIT 1`,
        [attemptGroupId]
      );
      return normalizeTxRow(rows[0]);
    },

    async applyCallbackAtomic({
      checkoutRequestId,
      payloadHash,
      sourceIp,
      rawPayload,
      nextStatus,
      resultCode,
      resultDesc,
      receiptNumber
    }) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");

        const logInsert = await client.query(
          `INSERT INTO callback_logs (
            checkout_request_id, payload_hash, source_ip, raw_payload, outcome
          ) VALUES ($1, $2, $3, $4::jsonb, 'UNMATCHED')
          ON CONFLICT (payload_hash) DO NOTHING
          RETURNING id`,
          [checkoutRequestId, payloadHash, sourceIp || null, rawPayload]
        );

        if (logInsert.rowCount === 0) {
          const existingRes = await client.query(
            `SELECT * FROM transactions WHERE checkout_request_id = $1`,
            [checkoutRequestId]
          );
          await client.query("COMMIT");
          return {
            duplicate: true,
            outcome: "DUPLICATE",
            transaction: normalizeTxRow(existingRes.rows[0])
          };
        }

        const logId = logInsert.rows[0].id;
        const txRes = await client.query(
          `SELECT * FROM transactions WHERE checkout_request_id = $1 FOR UPDATE`,
          [checkoutRequestId]
        );

        if (txRes.rowCount === 0) {
          await client.query("COMMIT");
          return { duplicate: false, outcome: "UNMATCHED", transaction: null };
        }

        const tx = txRes.rows[0];
        const cleanReceipt = sanitizeMpesaReceipt(receiptNumber);

        if (tx.status === "PENDING" && !TERMINAL_STATUSES.has(tx.status)) {
          const updatedRes = await client.query(
            `UPDATE transactions
             SET status = $1,
                 result_code = $2,
                 result_desc = $3,
                 mpesa_receipt_number = COALESCE($4, mpesa_receipt_number),
                 updated_at = NOW()
             WHERE id = $5 AND status = 'PENDING'
             RETURNING *`,
            [nextStatus, resultCode ?? null, resultDesc ?? null, cleanReceipt, tx.id]
          );

          await client.query(
            `UPDATE callback_logs
             SET transaction_id = $1, outcome = 'APPLIED'
             WHERE id = $2`,
            [tx.id, logId]
          );

          await client.query("COMMIT");
          return {
            duplicate: false,
            outcome: "APPLIED",
            transaction: normalizeTxRow(updatedRes.rows[0])
          };
        }

        if (
          tx.status === "SUCCESS" &&
          !tx.mpesa_receipt_number &&
          nextStatus === "SUCCESS" &&
          cleanReceipt
        ) {
          const updatedRes = await client.query(
            `UPDATE transactions
             SET mpesa_receipt_number = $1,
                 updated_at = NOW()
             WHERE id = $2 AND status = 'SUCCESS' AND mpesa_receipt_number IS NULL
             RETURNING *`,
            [cleanReceipt, tx.id]
          );

          await client.query(
            `UPDATE callback_logs
             SET transaction_id = $1, outcome = 'APPLIED'
             WHERE id = $2`,
            [tx.id, logId]
          );

          await client.query("COMMIT");
          return {
            duplicate: false,
            outcome: "APPLIED",
            transaction: normalizeTxRow(updatedRes.rows[0])
          };
        }

        await client.query(
          `UPDATE callback_logs
           SET transaction_id = $1, outcome = 'IGNORED_TERMINAL'
           WHERE id = $2`,
          [tx.id, logId]
        );

        await client.query("COMMIT");
        return {
          duplicate: false,
          outcome: "IGNORED_TERMINAL",
          transaction: normalizeTxRow(tx)
        };
      } catch (err) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Ignore rollback error
        }
        throw err;
      } finally {
        client.release();
      }
    },

    async applyReconciliationAtomic({
      id,
      nextStatus,
      resultCode,
      resultDesc,
      receiptNumber = null
    }) {
      if (!UUID_REGEX.test(String(id || ""))) {
        return { updated: false, transaction: null };
      }

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const { rows } = await client.query(
          `SELECT * FROM transactions WHERE id = $1 FOR UPDATE`,
          [id]
        );
        const tx = rows[0];
        const cleanReceipt = sanitizeMpesaReceipt(receiptNumber);

        if (!tx) {
          await client.query("COMMIT");
          return { updated: false, transaction: null };
        }

        if (tx.status === "PENDING") {
          const updatedRes = await client.query(
            `UPDATE transactions
             SET status = $1,
                 result_code = $2,
                 result_desc = $3,
                 mpesa_receipt_number = COALESCE($4, mpesa_receipt_number),
                 updated_at = NOW()
             WHERE id = $5 AND status = 'PENDING'
             RETURNING *`,
            [
              nextStatus,
              resultCode ?? null,
              resultDesc ?? "Reconciled via status check",
              cleanReceipt,
              id
            ]
          );
          await client.query("COMMIT");
          return { updated: true, transaction: normalizeTxRow(updatedRes.rows[0]) };
        }

        if (
          tx.status === "SUCCESS" &&
          !tx.mpesa_receipt_number &&
          nextStatus === "SUCCESS" &&
          cleanReceipt
        ) {
          const updatedRes = await client.query(
            `UPDATE transactions
             SET mpesa_receipt_number = $1,
                 updated_at = NOW()
             WHERE id = $2 AND status = 'SUCCESS' AND mpesa_receipt_number IS NULL
             RETURNING *`,
            [cleanReceipt, id]
          );
          await client.query("COMMIT");
          return { updated: true, transaction: normalizeTxRow(updatedRes.rows[0]) };
        }

        await client.query("COMMIT");
        return { updated: false, transaction: normalizeTxRow(tx) };
      } catch (err) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Ignore rollback error
        }
        throw err;
      } finally {
        client.release();
      }
    },

    async listTransactions({
      userId = null,
      status = "ALL",
      q = "",
      from = "",
      to = "",
      page = 1,
      pageSize = 10
    } = {}) {
      const safePageSize = Math.min(Math.max(Number(pageSize) || 10, 1), 50);
      const { whereSql, params } = buildPgFilterWhere(status, q, userId, { from, to });
      const requestedPage = Math.max(Number(page) || 1, 1);
      const initialOffset = (requestedPage - 1) * safePageSize;

      const summaryWhereObj = buildPgFilterWhere("ALL", "", userId, { from, to });
      const limitIdx = params.length + 1;
      const offsetIdx = params.length + 2;

      const [countRes, initialItemsRes, summaryRes] = await Promise.all([
        pool.query(`SELECT COUNT(*) AS total FROM transactions ${whereSql}`, params),
        pool.query(
          `SELECT * FROM transactions ${whereSql} ORDER BY created_at DESC LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
          [...params, safePageSize, initialOffset]
        ),
        pool.query(
          `SELECT
            COUNT(*) AS total_count,
            COALESCE(SUM(CASE WHEN status = 'SUCCESS' THEN 1 ELSE 0 END), 0) AS success_count,
            COALESCE(SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END), 0) AS pending_count,
            COALESCE(SUM(CASE WHEN status IN ('FAILED', 'CANCELLED', 'TIMED_OUT') THEN 1 ELSE 0 END), 0) AS failed_count,
            COALESCE(SUM(CASE WHEN status = 'SUCCESS' THEN amount ELSE 0 END), 0) AS total_collected
           FROM transactions ${summaryWhereObj.whereSql}`,
          summaryWhereObj.params
        )
      ]);

      const total = Number(countRes.rows[0]?.total || 0);
      const totalPages = Math.max(1, Math.ceil(total / safePageSize));
      const safePage = Math.min(requestedPage, totalPages);

      let itemsRes = initialItemsRes;
      if (safePage !== requestedPage) {
        const clampedOffset = (safePage - 1) * safePageSize;
        itemsRes = await pool.query(
          `SELECT * FROM transactions ${whereSql} ORDER BY created_at DESC LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
          [...params, safePageSize, clampedOffset]
        );
      }

      const s = summaryRes.rows[0] || {};
      return {
        items: itemsRes.rows.map(normalizeTxRow),
        total,
        page: safePage,
        pageSize: safePageSize,
        totalPages,
        summary: {
          total_count: Number(s.total_count || 0),
          success_count: Number(s.success_count || 0),
          pending_count: Number(s.pending_count || 0),
          failed_count: Number(s.failed_count || 0),
          total_collected: Number(s.total_collected || 0)
        }
      };
    },

    async listAllForExport({ userId = null, status = "ALL", q = "", from = "", to = "" } = {}) {
      const { whereSql, params } = buildPgFilterWhere(status, q, userId, { from, to });
      const { rows } = await pool.query(
        `SELECT * FROM transactions ${whereSql} ORDER BY created_at DESC LIMIT 5000`,
        params
      );
      return rows.map(normalizeTxRow);
    },

    async findStalePending(olderThanIso, limit = 25) {
      const { rows } = await pool.query(
        `SELECT * FROM transactions
         WHERE status = 'PENDING'
           AND checkout_request_id IS NOT NULL
           AND created_at < $1::timestamptz
         ORDER BY created_at ASC
         LIMIT $2`,
        [olderThanIso, limit]
      );
      return rows.map(normalizeTxRow);
    },

    async findSuccessMissingReceipt(sinceIso, limit = 25) {
      const { rows } = await pool.query(
        `SELECT * FROM transactions
         WHERE status = 'SUCCESS'
           AND mpesa_receipt_number IS NULL
           AND checkout_request_id IS NOT NULL
           AND created_at >= $1::timestamptz
         ORDER BY created_at DESC
         LIMIT $2`,
        [sinceIso, limit]
      );
      return rows.map(normalizeTxRow);
    },

    async listCallbackLogsForTransaction(transactionId) {
      if (!UUID_REGEX.test(String(transactionId || ""))) return [];
      const { rows } = await pool.query(
        `SELECT id, transaction_id, checkout_request_id, payload_hash, source_ip, outcome, received_at
         FROM callback_logs
         WHERE transaction_id = $1
         ORDER BY id ASC`,
        [transactionId]
      );
      return rows;
    },

    async listAdminTransactions({
      userId = "ALL",
      status = "ALL",
      q = "",
      from = "",
      to = "",
      page = 1,
      pageSize = 15
    } = {}) {
      const safePageSize = Math.min(Math.max(Number(pageSize) || 15, 1), 50);
      const clauses = [];
      const params = [];

      if (userId && userId !== "ALL" && UUID_REGEX.test(String(userId))) {
        params.push(userId);
        clauses.push(`t.user_id = $${params.length}`);
      }
      if (from) {
        params.push(from);
        clauses.push(`t.created_at >= $${params.length}::timestamptz`);
      }
      if (to) {
        params.push(to);
        clauses.push(`t.created_at <= $${params.length}::timestamptz`);
      }
      const normalizedStatus = String(status || "ALL").toUpperCase();
      if (VALID_FILTER_STATUSES.has(normalizedStatus) && normalizedStatus !== "ALL") {
        params.push(normalizedStatus);
        clauses.push(`t.status = $${params.length}`);
      }
      const search = String(q || "").trim();
      if (search) {
        params.push(`%${search}%`);
        const idx = params.length;
        clauses.push(
          `(t.phone_number ILIKE $${idx} OR COALESCE(t.mpesa_receipt_number, '') ILIKE $${idx} OR COALESCE(t.slot_label, '') ILIKE $${idx} OR COALESCE(t.reference, '') ILIKE $${idx} OR COALESCE(u.full_name, '') ILIKE $${idx} OR COALESCE(u.email, '') ILIKE $${idx})`
        );
      }

      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const requestedPage = Math.max(Number(page) || 1, 1);
      const initialOffset = (requestedPage - 1) * safePageSize;

      const summaryWhereObj = buildPgFilterWhere("ALL", "", null, { from, to });
      const limitIdx = params.length + 1;
      const offsetIdx = params.length + 2;

      const [countRes, initialItemsRes, summaryRes] = await Promise.all([
        pool.query(
          `SELECT COUNT(*) AS total FROM transactions t LEFT JOIN users u ON u.id = t.user_id ${whereSql}`,
          params
        ),
        pool.query(
          `SELECT t.*, u.full_name AS user_name, u.email AS user_email
           FROM transactions t
           LEFT JOIN users u ON u.id = t.user_id
           ${whereSql}
           ORDER BY t.created_at DESC
           LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
          [...params, safePageSize, initialOffset]
        ),
        pool.query(
          `SELECT
            COUNT(*) AS total_count,
            COALESCE(SUM(CASE WHEN status = 'SUCCESS' THEN 1 ELSE 0 END), 0) AS success_count,
            COALESCE(SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END), 0) AS pending_count,
            COALESCE(SUM(CASE WHEN status IN ('FAILED', 'CANCELLED', 'TIMED_OUT') THEN 1 ELSE 0 END), 0) AS failed_count,
            COALESCE(SUM(CASE WHEN status = 'SUCCESS' THEN amount ELSE 0 END), 0) AS total_collected
           FROM transactions ${summaryWhereObj.whereSql}`,
          summaryWhereObj.params
        )
      ]);

      const total = Number(countRes.rows[0]?.total || 0);
      const totalPages = Math.max(1, Math.ceil(total / safePageSize));
      const safePage = Math.min(requestedPage, totalPages);

      let itemsRes = initialItemsRes;
      if (safePage !== requestedPage) {
        const clampedOffset = (safePage - 1) * safePageSize;
        itemsRes = await pool.query(
          `SELECT t.*, u.full_name AS user_name, u.email AS user_email
           FROM transactions t
           LEFT JOIN users u ON u.id = t.user_id
           ${whereSql}
           ORDER BY t.created_at DESC
           LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
          [...params, safePageSize, clampedOffset]
        );
      }

      const s = summaryRes.rows[0] || {};
      return {
        items: itemsRes.rows.map(normalizeTxRow),
        total,
        page: safePage,
        pageSize: safePageSize,
        totalPages,
        summary: {
          total_count: Number(s.total_count || 0),
          success_count: Number(s.success_count || 0),
          pending_count: Number(s.pending_count || 0),
          failed_count: Number(s.failed_count || 0),
          total_collected: Number(s.total_collected || 0)
        }
      };
    },

    async listAdminTransactionsForExport({ userId = "ALL", status = "ALL", q = "", from = "", to = "" } = {}) {
      const clauses = [];
      const params = [];
      if (userId && userId !== "ALL" && UUID_REGEX.test(String(userId))) {
        params.push(userId);
        clauses.push(`t.user_id = $${params.length}`);
      }
      if (from) {
        params.push(from);
        clauses.push(`t.created_at >= $${params.length}::timestamptz`);
      }
      if (to) {
        params.push(to);
        clauses.push(`t.created_at <= $${params.length}::timestamptz`);
      }
      const normalizedStatus = String(status || "ALL").toUpperCase();
      if (VALID_FILTER_STATUSES.has(normalizedStatus) && normalizedStatus !== "ALL") {
        params.push(normalizedStatus);
        clauses.push(`t.status = $${params.length}`);
      }
      const search = String(q || "").trim();
      if (search) {
        params.push(`%${search}%`);
        const idx = params.length;
        clauses.push(
          `(t.phone_number ILIKE $${idx} OR COALESCE(t.mpesa_receipt_number, '') ILIKE $${idx} OR COALESCE(t.slot_label, '') ILIKE $${idx} OR COALESCE(t.reference, '') ILIKE $${idx} OR COALESCE(u.full_name, '') ILIKE $${idx} OR COALESCE(u.email, '') ILIKE $${idx})`
        );
      }
      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const { rows } = await pool.query(
        `SELECT t.*, u.full_name AS user_name, u.email AS user_email
         FROM transactions t
         LEFT JOIN users u ON u.id = t.user_id
         ${whereSql}
         ORDER BY t.created_at DESC
         LIMIT 5000`,
        params
      );
      return rows.map(normalizeTxRow);
    },

    async listRecentCallbackLogs(limit = 50) {
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
      const { rows } = await pool.query(
        `SELECT id, transaction_id, checkout_request_id, source_ip, outcome, received_at, raw_payload
         FROM callback_logs
         ORDER BY id DESC
         LIMIT $1`,
        [safeLimit]
      );
      return rows.map((r) => ({
        ...r,
        id: Number(r.id),
        received_at: r.received_at instanceof Date ? r.received_at.toISOString() : r.received_at,
        raw_payload: typeof r.raw_payload === "string" ? r.raw_payload : JSON.stringify(r.raw_payload)
      }));
    },

    async getShiftSummary({ from = "", to = "" } = {}) {
      const clauses = [];
      const params = [];
      if (from) {
        params.push(from);
        clauses.push(`t.created_at >= $${params.length}::timestamptz`);
      }
      if (to) {
        params.push(to);
        clauses.push(`t.created_at <= $${params.length}::timestamptz`);
      }
      const joinFilter = clauses.length > 0 ? `AND ${clauses.join(" AND ")}` : "";
      const { rows } = await pool.query(
        `SELECT
          u.id AS user_id,
          u.full_name,
          u.email,
          u.business_name,
          COUNT(t.id) AS tx_count,
          COALESCE(SUM(CASE WHEN t.status = 'SUCCESS' THEN 1 ELSE 0 END), 0) AS success_count,
          COALESCE(SUM(CASE WHEN t.status = 'PENDING' THEN 1 ELSE 0 END), 0) AS pending_count,
          COALESCE(SUM(CASE WHEN t.status IN ('FAILED', 'CANCELLED', 'TIMED_OUT') THEN 1 ELSE 0 END), 0) AS failed_count,
          COALESCE(SUM(CASE WHEN t.status = 'SUCCESS' THEN t.amount ELSE 0 END), 0) AS total_collected
         FROM users u
         LEFT JOIN transactions t ON t.user_id = u.id ${joinFilter}
         GROUP BY u.id
         ORDER BY total_collected DESC, u.created_at ASC`,
        params
      );
      const operators = rows.map((r) => ({
        user_id: r.user_id,
        full_name: r.full_name,
        email: r.email,
        business_name: r.business_name || "",
        tx_count: Number(r.tx_count || 0),
        success_count: Number(r.success_count || 0),
        pending_count: Number(r.pending_count || 0),
        failed_count: Number(r.failed_count || 0),
        total_collected: Number(r.total_collected || 0)
      }));
      const totals = operators.reduce(
        (acc, op) => {
          acc.tx_count += op.tx_count;
          acc.success_count += op.success_count;
          acc.pending_count += op.pending_count;
          acc.failed_count += op.failed_count;
          acc.total_collected += op.total_collected;
          return acc;
        },
        { tx_count: 0, success_count: 0, pending_count: 0, failed_count: 0, total_collected: 0 }
      );
      return { operators, totals };
    },

    async recordAuditLog({
      actorId = null,
      actorEmail = null,
      action,
      targetUserId = null,
      targetEmail = null,
      details = null,
      ipAddress = null
    }) {
      await pool.query(
        `INSERT INTO admin_audit_logs (
          actor_id, actor_email, action, target_user_id, target_email, details, ip_address
        ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          actorId && UUID_REGEX.test(String(actorId)) ? actorId : null,
          actorEmail || null,
          String(action || "unknown").slice(0, 64),
          targetUserId && UUID_REGEX.test(String(targetUserId)) ? targetUserId : null,
          targetEmail || null,
          details ? String(details).slice(0, 1000) : null,
          ipAddress ? String(ipAddress).slice(0, 64) : null
        ]
      );
    },

    async listAdminAuditLogs(limit = 50) {
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
      const { rows } = await pool.query(
        `SELECT id, actor_id, actor_email, action, target_user_id, target_email, details, ip_address, created_at
         FROM admin_audit_logs
         ORDER BY id DESC
         LIMIT $1`,
        [safeLimit]
      );
      return rows.map((r) => ({
        ...r,
        id: Number(r.id),
        created_at: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at
      }));
    },

    async close() {
      await pool.end();
    }
  };
}

function createSqliteRepository(dbPath = "./data/payments.db") {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      full_name TEXT NOT NULL,
      business_name TEXT,
      phone_number TEXT,
      role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
      is_active INTEGER NOT NULL DEFAULT 1,
      prompt_labels_json TEXT NOT NULL DEFAULT '["Prompt 1","Prompt 2","Prompt 3"]',
      gateway_api_key_enc TEXT,
      gateway_key_last4 TEXT,
      totp_secret_enc TEXT,
      totp_enabled INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      user_agent TEXT,
      ip_address TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_user_id
      ON user_sessions (user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires
      ON user_sessions (expires_at);

    CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY,
      user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      idempotency_key TEXT UNIQUE,
      attempt_group_id TEXT,
      attempt_number INTEGER NOT NULL DEFAULT 1,
      slot_label TEXT,
      reference TEXT,
      phone_number TEXT NOT NULL,
      amount INTEGER NOT NULL CHECK (amount > 0),
      status TEXT NOT NULL CHECK (status IN ('PENDING','SUCCESS','FAILED','CANCELLED','TIMED_OUT')),
      merchant_request_id TEXT,
      checkout_request_id TEXT UNIQUE,
      mpesa_receipt_number TEXT,
      result_code TEXT,
      result_desc TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_tx_status_created
      ON transactions (status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_tx_phone
      ON transactions (phone_number);
    CREATE INDEX IF NOT EXISTS idx_tx_receipt
      ON transactions (mpesa_receipt_number);

    CREATE TABLE IF NOT EXISTS callback_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      transaction_id TEXT REFERENCES transactions(id) ON DELETE SET NULL,
      checkout_request_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL UNIQUE,
      source_ip TEXT,
      raw_payload TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('APPLIED', 'IGNORED_TERMINAL', 'UNMATCHED')),
      received_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_cb_checkout
      ON callback_logs (checkout_request_id);

    CREATE TABLE IF NOT EXISTS admin_audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      actor_email TEXT,
      action TEXT NOT NULL,
      target_user_id TEXT,
      target_email TEXT,
      details TEXT,
      ip_address TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_audit_created
      ON admin_audit_logs (created_at DESC);

    UPDATE transactions
    SET result_desc = COALESCE(NULLIF(mpesa_receipt_number, ''), result_desc),
        mpesa_receipt_number = NULL
    WHERE mpesa_receipt_number IS NOT NULL
      AND (mpesa_receipt_number LIKE '% %' OR mpesa_receipt_number LIKE '%-%' OR length(mpesa_receipt_number) < 8);
  `);

  const sqliteUserCols = new Set(
    db.prepare(`PRAGMA table_info(users)`).all().map((c) => c.name)
  );
  if (!sqliteUserCols.has("is_active")) {
    db.exec(`ALTER TABLE users ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1;`);
  }
  if (!sqliteUserCols.has("totp_secret_enc")) {
    db.exec(`ALTER TABLE users ADD COLUMN totp_secret_enc TEXT;`);
  }
  if (!sqliteUserCols.has("totp_enabled")) {
    db.exec(`ALTER TABLE users ADD COLUMN totp_enabled INTEGER NOT NULL DEFAULT 0;`);
  }

  const sqliteCols = new Set(
    db.prepare(`PRAGMA table_info(transactions)`).all().map((c) => c.name)
  );
  if (!sqliteCols.has("user_id")) {
    db.exec(`ALTER TABLE transactions ADD COLUMN user_id TEXT REFERENCES users(id) ON DELETE SET NULL;`);
  }
  if (!sqliteCols.has("attempt_group_id")) {
    db.exec(`ALTER TABLE transactions ADD COLUMN attempt_group_id TEXT;`);
  }
  if (!sqliteCols.has("attempt_number")) {
    db.exec(`ALTER TABLE transactions ADD COLUMN attempt_number INTEGER NOT NULL DEFAULT 1;`);
  }
  if (!sqliteCols.has("reference")) {
    db.exec(`ALTER TABLE transactions ADD COLUMN reference TEXT;`);
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_tx_user_created
      ON transactions (user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_tx_user_status_created
      ON transactions (user_id, status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_tx_phone_pending
      ON transactions (phone_number, status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_tx_attempt_group
      ON transactions (attempt_group_id);
  `);

  const stmts = {
    countUsers: db.prepare(`SELECT COUNT(*) AS cnt FROM users`),
    insertUser: db.prepare(`
      INSERT INTO users (
        id, email, password_hash, full_name, business_name, phone_number, role, prompt_labels_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    claimUnassignedTx: db.prepare(`UPDATE transactions SET user_id = ? WHERE user_id IS NULL`),
    findUserByEmail: db.prepare(`SELECT * FROM users WHERE email = ?`),
    findUserById: db.prepare(`SELECT * FROM users WHERE id = ?`),
    updateUserProfile: db.prepare(`
      UPDATE users
      SET full_name = ?, business_name = ?, phone_number = ?, prompt_labels_json = ?, updated_at = ?
      WHERE id = ?
    `),
    updateUserGatewayKey: db.prepare(`
      UPDATE users
      SET gateway_api_key_enc = ?, gateway_key_last4 = ?, updated_at = ?
      WHERE id = ?
    `),
    updateUserPassword: db.prepare(`UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?`),
    updateUserTotp: db.prepare(`
      UPDATE users SET totp_secret_enc = ?, totp_enabled = ?, updated_at = ? WHERE id = ?
    `),
    insertSession: db.prepare(`
      INSERT INTO user_sessions (id, user_id, token_hash, user_agent, ip_address, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `),
    listUserSessions: db.prepare(`
      SELECT id, user_agent, ip_address, expires_at, created_at
      FROM user_sessions
      WHERE user_id = ? AND expires_at > ?
      ORDER BY created_at DESC
    `),
    deleteUserSessionById: db.prepare(`DELETE FROM user_sessions WHERE id = ? AND user_id = ?`),
    deleteExpiredSessions: db.prepare(`DELETE FROM user_sessions WHERE expires_at <= ?`),
    findSessionWithUser: db.prepare(`
      SELECT u.*, s.id AS session_id, s.expires_at AS session_expires_at
      FROM user_sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?
    `),
    deleteSessionByTokenHash: db.prepare(`DELETE FROM user_sessions WHERE token_hash = ?`),
    deleteOtherUserSessions: db.prepare(`DELETE FROM user_sessions WHERE user_id = ? AND id <> ?`),
    deleteAllUserSessions: db.prepare(`DELETE FROM user_sessions WHERE user_id = ?`),
    countActiveAdmins: db.prepare(`SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND is_active = 1`),
    updateUserAdminFields: db.prepare(`
      UPDATE users
      SET role = COALESCE(?, role),
          is_active = COALESCE(?, is_active),
          updated_at = ?
      WHERE id = ?
    `),
    userStats: db.prepare(`
      SELECT
        COUNT(*) AS total_count,
        COALESCE(SUM(CASE WHEN status = 'SUCCESS' THEN 1 ELSE 0 END), 0) AS success_count,
        COALESCE(SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END), 0) AS pending_count,
        COALESCE(SUM(CASE WHEN status IN ('FAILED', 'CANCELLED', 'TIMED_OUT') THEN 1 ELSE 0 END), 0) AS failed_count,
        COALESCE(SUM(CASE WHEN status = 'SUCCESS' THEN amount ELSE 0 END), 0) AS total_collected
      FROM transactions
      WHERE user_id = ?
    `),
    findByIdempotencyKey: db.prepare(`SELECT * FROM transactions WHERE idempotency_key = ?`),
    findById: db.prepare(`SELECT * FROM transactions WHERE id = ?`),
    findByIdForUser: db.prepare(`SELECT * FROM transactions WHERE id = ? AND user_id = ?`),
    findByCheckoutId: db.prepare(`SELECT * FROM transactions WHERE checkout_request_id = ?`),
    insertTx: db.prepare(`
      INSERT INTO transactions (
        id, user_id, idempotency_key, attempt_group_id, attempt_number, slot_label, reference, phone_number, amount, status,
        merchant_request_id, checkout_request_id, mpesa_receipt_number,
        result_code, result_desc, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    findActivePendingByPhone: db.prepare(`
      SELECT * FROM transactions
      WHERE phone_number = ?
        AND status = 'PENDING'
        AND created_at >= ?
      ORDER BY created_at DESC
      LIMIT 1
    `),
    findSucceededInAttemptGroup: db.prepare(`
      SELECT * FROM transactions
      WHERE attempt_group_id = ?
        AND status = 'SUCCESS'
      ORDER BY created_at DESC
      LIMIT 1
    `),
    findSucceededInAttemptGroupForUser: db.prepare(`
      SELECT * FROM transactions
      WHERE attempt_group_id = ?
        AND user_id = ?
        AND status = 'SUCCESS'
      ORDER BY created_at DESC
      LIMIT 1
    `),
    findCallbackByHash: db.prepare(`SELECT id, outcome FROM callback_logs WHERE payload_hash = ?`),
    insertCallbackLog: db.prepare(`
      INSERT INTO callback_logs (
        transaction_id, checkout_request_id, payload_hash, source_ip, raw_payload, outcome, received_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(payload_hash) DO NOTHING
    `),
    updateTxFromCallback: db.prepare(`
      UPDATE transactions
      SET status = ?,
          result_code = ?,
          result_desc = ?,
          mpesa_receipt_number = COALESCE(?, mpesa_receipt_number),
          updated_at = ?
      WHERE id = ? AND status = 'PENDING'
    `),
    backfillTxReceipt: db.prepare(`
      UPDATE transactions
      SET mpesa_receipt_number = ?,
          updated_at = ?
      WHERE id = ? AND status = 'SUCCESS' AND mpesa_receipt_number IS NULL
    `),
    findStalePending: db.prepare(`
      SELECT * FROM transactions
      WHERE status = 'PENDING'
        AND checkout_request_id IS NOT NULL
        AND created_at < ?
      ORDER BY created_at ASC
      LIMIT ?
    `),
    findSuccessMissingReceipt: db.prepare(`
      SELECT * FROM transactions
      WHERE status = 'SUCCESS'
        AND mpesa_receipt_number IS NULL
        AND checkout_request_id IS NOT NULL
        AND created_at >= ?
      ORDER BY created_at DESC
      LIMIT ?
    `),
    summaryAll: db.prepare(`
      SELECT
        COUNT(*) AS total_count,
        COALESCE(SUM(CASE WHEN status = 'SUCCESS' THEN 1 ELSE 0 END), 0) AS success_count,
        COALESCE(SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END), 0) AS pending_count,
        COALESCE(SUM(CASE WHEN status IN ('FAILED', 'CANCELLED', 'TIMED_OUT') THEN 1 ELSE 0 END), 0) AS failed_count,
        COALESCE(SUM(CASE WHEN status = 'SUCCESS' THEN amount ELSE 0 END), 0) AS total_collected
      FROM transactions
    `),
    listCallbackLogsByTx: db.prepare(`
      SELECT id, transaction_id, checkout_request_id, payload_hash, source_ip, outcome, received_at
      FROM callback_logs
      WHERE transaction_id = ?
      ORDER BY id ASC
    `),
    insertAuditLog: db.prepare(`
      INSERT INTO admin_audit_logs (
        actor_id, actor_email, action, target_user_id, target_email, details, ip_address, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `),
    listAuditLogs: db.prepare(`
      SELECT id, actor_id, actor_email, action, target_user_id, target_email, details, ip_address, created_at
      FROM admin_audit_logs
      ORDER BY id DESC
      LIMIT ?
    `)
  };

  function runInImmediateTx(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback error if transaction is already closed
      }
      throw err;
    }
  }

  function buildFilterWhere(status, q, userId = null, { from = "", to = "" } = {}) {
    const clauses = [];
    const params = [];

    if (userId) {
      clauses.push("user_id = ?");
      params.push(userId);
    }
    if (from) {
      clauses.push("created_at >= ?");
      params.push(from);
    }
    if (to) {
      clauses.push("created_at <= ?");
      params.push(to);
    }

    const normalizedStatus = String(status || "ALL").toUpperCase();
    if (VALID_FILTER_STATUSES.has(normalizedStatus) && normalizedStatus !== "ALL") {
      clauses.push("status = ?");
      params.push(normalizedStatus);
    }

    const search = String(q || "").trim();
    if (search) {
      const like = `%${search}%`;
      clauses.push(
        "(phone_number LIKE ? OR COALESCE(mpesa_receipt_number, '') LIKE ? OR COALESCE(slot_label, '') LIKE ? OR COALESCE(reference, '') LIKE ?)"
      );
      params.push(like, like, like, like);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    return { whereSql, params };
  }

  return {
    dialect: "sqlite",

    async init() { },

    async ping() {
      db.prepare("SELECT 1").get();
      return true;
    },

    async findByIdempotencyKey(key) {
      if (!key) return null;
      return normalizeTxRow(stmts.findByIdempotencyKey.get(key));
    },

    async findById(id, userId = null) {
      if (userId) {
        return normalizeTxRow(stmts.findByIdForUser.get(id, userId));
      }
      return normalizeTxRow(stmts.findById.get(id));
    },

    async countUsers() {
      const row = stmts.countUsers.get();
      return Number(row?.cnt || 0);
    },

    async createUser({
      id,
      email,
      password_hash,
      full_name,
      business_name = null,
      phone_number = null,
      role = "user",
      prompt_labels_json = '["Prompt 1","Prompt 2","Prompt 3"]'
    }) {
      const now = new Date().toISOString();
      stmts.insertUser.run(
        id,
        String(email).toLowerCase(),
        password_hash,
        full_name,
        business_name || null,
        phone_number || null,
        role,
        prompt_labels_json,
        now,
        now
      );
      return stmts.findUserById.get(id) || null;
    },

    async claimUnassignedTransactions(userId) {
      const info = stmts.claimUnassignedTx.run(userId);
      return Number(info?.changes || 0);
    },

    async findUserByEmail(email) {
      if (!email) return null;
      return stmts.findUserByEmail.get(String(email).trim().toLowerCase()) || null;
    },

    async findUserById(id) {
      if (!id) return null;
      return stmts.findUserById.get(id) || null;
    },

    async updateUserProfile(id, { full_name, business_name, phone_number, prompt_labels_json }) {
      const now = new Date().toISOString();
      stmts.updateUserProfile.run(
        full_name,
        business_name || null,
        phone_number || null,
        prompt_labels_json,
        now,
        id
      );
      return stmts.findUserById.get(id) || null;
    },

    async updateUserGatewayKey(id, { gateway_api_key_enc, gateway_key_last4 }) {
      const now = new Date().toISOString();
      stmts.updateUserGatewayKey.run(
        gateway_api_key_enc || null,
        gateway_key_last4 || null,
        now,
        id
      );
      return stmts.findUserById.get(id) || null;
    },

    async updateUserPassword(id, passwordHash) {
      const now = new Date().toISOString();
      stmts.updateUserPassword.run(passwordHash, now, id);
    },

    async updateUserTotp(id, { totp_secret_enc, totp_enabled }) {
      const now = new Date().toISOString();
      stmts.updateUserTotp.run(totp_secret_enc ?? null, totp_enabled ? 1 : 0, now, id);
      return stmts.findUserById.get(id) || null;
    },

    async createSession({ id, user_id, token_hash, user_agent = null, ip_address = null, expires_at }) {
      const now = new Date().toISOString();
      stmts.insertSession.run(
        id,
        user_id,
        token_hash,
        user_agent || null,
        ip_address || null,
        expires_at,
        now
      );
    },

    async listUserSessions(userId) {
      if (!userId) return [];
      const now = new Date().toISOString();
      return stmts.listUserSessions.all(userId, now).map((r) => ({
        id: r.id,
        user_agent: r.user_agent || "",
        ip_address: r.ip_address || "",
        expires_at: r.expires_at,
        created_at: r.created_at
      }));
    },

    async deleteUserSessionById(userId, sessionId) {
      if (!userId || !sessionId) return false;
      const info = stmts.deleteUserSessionById.run(sessionId, userId);
      return Number(info?.changes || 0) > 0;
    },

    async deleteExpiredSessions(nowIso) {
      const info = stmts.deleteExpiredSessions.run(nowIso || new Date().toISOString());
      return Number(info?.changes || 0);
    },

    async findSessionWithUser(tokenHash) {
      if (!tokenHash) return null;
      return stmts.findSessionWithUser.get(tokenHash) || null;
    },

    async deleteSessionByTokenHash(tokenHash) {
      if (!tokenHash) return;
      stmts.deleteSessionByTokenHash.run(tokenHash);
    },

    async deleteOtherUserSessions(userId, keepSessionId) {
      stmts.deleteOtherUserSessions.run(userId, keepSessionId);
    },

    async deleteAllUserSessions(userId) {
      if (!userId) return;
      stmts.deleteAllUserSessions.run(userId);
    },

    async countActiveAdmins() {
      const row = stmts.countActiveAdmins.get();
      return Number(row?.cnt || 0);
    },

    async updateUserAdminFields(id, { role, is_active }) {
      const now = new Date().toISOString();
      const activeInt = typeof is_active === "boolean" ? (is_active ? 1 : 0) : null;
      stmts.updateUserAdminFields.run(role ?? null, activeInt, now, id);
      return stmts.findUserById.get(id) || null;
    },

    async getAdminOverview(todayStartIso) {
      const u = db
        .prepare(
          `SELECT
            COUNT(*) AS total_users,
            COALESCE(SUM(CASE WHEN is_active = 1 THEN 1 ELSE 0 END), 0) AS active_users,
            COALESCE(SUM(CASE WHEN role = 'admin' AND is_active = 1 THEN 1 ELSE 0 END), 0) AS admin_count
           FROM users`
        )
        .get();
      const t = db
        .prepare(
          `SELECT
            COUNT(*) AS total_transactions,
            COALESCE(SUM(CASE WHEN status = 'SUCCESS' THEN 1 ELSE 0 END), 0) AS success_count,
            COALESCE(SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END), 0) AS pending_count,
            COALESCE(SUM(CASE WHEN status IN ('FAILED', 'CANCELLED', 'TIMED_OUT') THEN 1 ELSE 0 END), 0) AS failed_count,
            COALESCE(SUM(CASE WHEN status = 'SUCCESS' THEN amount ELSE 0 END), 0) AS total_collected,
            COALESCE(SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END), 0) AS today_count,
            COALESCE(SUM(CASE WHEN status = 'SUCCESS' AND created_at >= ? THEN amount ELSE 0 END), 0) AS today_collected
           FROM transactions`
        )
        .get(todayStartIso, todayStartIso);
      return {
        total_users: Number(u?.total_users || 0),
        active_users: Number(u?.active_users || 0),
        admin_count: Number(u?.admin_count || 0),
        total_transactions: Number(t?.total_transactions || 0),
        success_count: Number(t?.success_count || 0),
        pending_count: Number(t?.pending_count || 0),
        failed_count: Number(t?.failed_count || 0),
        total_collected: Number(t?.total_collected || 0),
        today_count: Number(t?.today_count || 0),
        today_collected: Number(t?.today_collected || 0)
      };
    },

    async listUsersWithStats({ q = "" } = {}) {
      const search = String(q || "").trim();
      const params = [];
      let whereSql = "";
      if (search) {
        const like = `%${search}%`;
        whereSql = `WHERE u.full_name LIKE ? OR u.email LIKE ? OR COALESCE(u.business_name, '') LIKE ?`;
        params.push(like, like, like);
      }
      const rows = db
        .prepare(
          `SELECT
            u.*,
            COUNT(t.id) AS tx_count,
            COALESCE(SUM(CASE WHEN t.status = 'SUCCESS' THEN 1 ELSE 0 END), 0) AS success_count,
            COALESCE(SUM(CASE WHEN t.status = 'SUCCESS' THEN t.amount ELSE 0 END), 0) AS total_collected
           FROM users u
           LEFT JOIN transactions t ON t.user_id = u.id
           ${whereSql}
           GROUP BY u.id
           ORDER BY u.created_at ASC`
        )
        .all(...params);
      return rows.map((r) => ({
        ...r,
        tx_count: Number(r.tx_count || 0),
        success_count: Number(r.success_count || 0),
        total_collected: Number(r.total_collected || 0)
      }));
    },

    async getUserStats(userId) {
      const s = stmts.userStats.get(userId) || {};
      return {
        total_count: Number(s.total_count || 0),
        success_count: Number(s.success_count || 0),
        pending_count: Number(s.pending_count || 0),
        failed_count: Number(s.failed_count || 0),
        total_collected: Number(s.total_collected || 0)
      };
    },

    async findByCheckoutRequestId(checkoutRequestId) {
      return normalizeTxRow(stmts.findByCheckoutId.get(checkoutRequestId));
    },

    async createTransaction(tx) {
      const now = tx.created_at || new Date().toISOString();
      const attemptGroupId = tx.attempt_group_id || tx.id;
      const attemptNumber = Number(tx.attempt_number || 1);
      stmts.insertTx.run(
        tx.id,
        tx.user_id || null,
        tx.idempotency_key || null,
        attemptGroupId,
        attemptNumber,
        tx.slot_label || null,
        tx.reference || null,
        tx.phone_number,
        tx.amount,
        tx.status,
        tx.merchant_request_id || null,
        tx.checkout_request_id || null,
        tx.mpesa_receipt_number || null,
        tx.result_code || null,
        tx.result_desc || null,
        now,
        tx.updated_at || now
      );
      return normalizeTxRow(stmts.findById.get(tx.id));
    },

    async findActivePendingByPhone(phoneNumber, sinceIso) {
      return normalizeTxRow(stmts.findActivePendingByPhone.get(phoneNumber, sinceIso));
    },

    async findSucceededInAttemptGroup(attemptGroupId, userId = null) {
      if (!attemptGroupId) return null;
      if (userId) {
        return normalizeTxRow(stmts.findSucceededInAttemptGroupForUser.get(attemptGroupId, userId));
      }
      return normalizeTxRow(stmts.findSucceededInAttemptGroup.get(attemptGroupId));
    },

    async applyCallbackAtomic({
      checkoutRequestId,
      payloadHash,
      sourceIp,
      rawPayload,
      nextStatus,
      resultCode,
      resultDesc,
      receiptNumber
    }) {
      return runInImmediateTx(() => {
        const existingLog = stmts.findCallbackByHash.get(payloadHash);
        if (existingLog) {
          const existingTx = stmts.findByCheckoutId.get(checkoutRequestId) || null;
          return {
            duplicate: true,
            outcome: "DUPLICATE",
            transaction: normalizeTxRow(existingTx)
          };
        }

        const now = new Date().toISOString();
        const tx = stmts.findByCheckoutId.get(checkoutRequestId) || null;
        const cleanReceipt = sanitizeMpesaReceipt(receiptNumber);

        if (!tx) {
          stmts.insertCallbackLog.run(
            null,
            checkoutRequestId,
            payloadHash,
            sourceIp || null,
            rawPayload,
            "UNMATCHED",
            now
          );
          return { duplicate: false, outcome: "UNMATCHED", transaction: null };
        }

        if (tx.status === "PENDING" && !TERMINAL_STATUSES.has(tx.status)) {
          stmts.updateTxFromCallback.run(
            nextStatus,
            resultCode ?? null,
            resultDesc ?? null,
            cleanReceipt,
            now,
            tx.id
          );
          stmts.insertCallbackLog.run(
            tx.id,
            checkoutRequestId,
            payloadHash,
            sourceIp || null,
            rawPayload,
            "APPLIED",
            now
          );
          return {
            duplicate: false,
            outcome: "APPLIED",
            transaction: normalizeTxRow(stmts.findById.get(tx.id))
          };
        }

        if (
          tx.status === "SUCCESS" &&
          !tx.mpesa_receipt_number &&
          nextStatus === "SUCCESS" &&
          cleanReceipt
        ) {
          stmts.backfillTxReceipt.run(cleanReceipt, now, tx.id);
          stmts.insertCallbackLog.run(
            tx.id,
            checkoutRequestId,
            payloadHash,
            sourceIp || null,
            rawPayload,
            "APPLIED",
            now
          );
          return {
            duplicate: false,
            outcome: "APPLIED",
            transaction: normalizeTxRow(stmts.findById.get(tx.id))
          };
        }

        stmts.insertCallbackLog.run(
          tx.id,
          checkoutRequestId,
          payloadHash,
          sourceIp || null,
          rawPayload,
          "IGNORED_TERMINAL",
          now
        );
        return {
          duplicate: false,
          outcome: "IGNORED_TERMINAL",
          transaction: normalizeTxRow(tx)
        };
      });
    },

    async applyReconciliationAtomic({
      id,
      nextStatus,
      resultCode,
      resultDesc,
      receiptNumber = null
    }) {
      return runInImmediateTx(() => {
        const tx = stmts.findById.get(id);
        const cleanReceipt = sanitizeMpesaReceipt(receiptNumber);
        if (!tx) {
          return { updated: false, transaction: null };
        }
        const now = new Date().toISOString();

        if (tx.status === "PENDING") {
          stmts.updateTxFromCallback.run(
            nextStatus,
            resultCode ?? null,
            resultDesc ?? "Reconciled via status check",
            cleanReceipt,
            now,
            id
          );
          return { updated: true, transaction: normalizeTxRow(stmts.findById.get(id)) };
        }

        if (
          tx.status === "SUCCESS" &&
          !tx.mpesa_receipt_number &&
          nextStatus === "SUCCESS" &&
          cleanReceipt
        ) {
          stmts.backfillTxReceipt.run(cleanReceipt, now, id);
          return { updated: true, transaction: normalizeTxRow(stmts.findById.get(id)) };
        }

        return { updated: false, transaction: normalizeTxRow(tx) };
      });
    },

    async listTransactions({
      userId = null,
      status = "ALL",
      q = "",
      from = "",
      to = "",
      page = 1,
      pageSize = 10
    } = {}) {
      const safePageSize = Math.min(Math.max(Number(pageSize) || 10, 1), 50);
      const { whereSql, params } = buildFilterWhere(status, q, userId, { from, to });

      const countRow = db
        .prepare(`SELECT COUNT(*) AS total FROM transactions ${whereSql}`)
        .get(...params);
      const total = Number(countRow?.total || 0);
      const totalPages = Math.max(1, Math.ceil(total / safePageSize));
      const safePage = Math.min(Math.max(Number(page) || 1, 1), totalPages);
      const offset = (safePage - 1) * safePageSize;

      const items = db
        .prepare(
          `SELECT * FROM transactions ${whereSql} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`
        )
        .all(...params, safePageSize, offset)
        .map(normalizeTxRow);

      const sumWhere = buildFilterWhere("ALL", "", userId, { from, to });
      const summary = db
        .prepare(
          `SELECT
            COUNT(*) AS total_count,
            COALESCE(SUM(CASE WHEN status = 'SUCCESS' THEN 1 ELSE 0 END), 0) AS success_count,
            COALESCE(SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END), 0) AS pending_count,
            COALESCE(SUM(CASE WHEN status IN ('FAILED', 'CANCELLED', 'TIMED_OUT') THEN 1 ELSE 0 END), 0) AS failed_count,
            COALESCE(SUM(CASE WHEN status = 'SUCCESS' THEN amount ELSE 0 END), 0) AS total_collected
           FROM transactions ${sumWhere.whereSql}`
        )
        .get(...sumWhere.params);

      return {
        items,
        total,
        page: safePage,
        pageSize: safePageSize,
        totalPages,
        summary
      };
    },

    async listAllForExport({ userId = null, status = "ALL", q = "", from = "", to = "" } = {}) {
      const { whereSql, params } = buildFilterWhere(status, q, userId, { from, to });
      return db
        .prepare(
          `SELECT * FROM transactions ${whereSql} ORDER BY created_at DESC, rowid DESC LIMIT 5000`
        )
        .all(...params)
        .map(normalizeTxRow);
    },

    async findStalePending(olderThanIso, limit = 25) {
      return stmts.findStalePending.all(olderThanIso, limit).map(normalizeTxRow);
    },

    async findSuccessMissingReceipt(sinceIso, limit = 25) {
      return stmts.findSuccessMissingReceipt.all(sinceIso, limit).map(normalizeTxRow);
    },

    async listCallbackLogsForTransaction(transactionId) {
      return stmts.listCallbackLogsByTx.all(transactionId);
    },

    async listAdminTransactions({
      userId = "ALL",
      status = "ALL",
      q = "",
      from = "",
      to = "",
      page = 1,
      pageSize = 15
    } = {}) {
      const safePageSize = Math.min(Math.max(Number(pageSize) || 15, 1), 50);
      const clauses = [];
      const params = [];
      if (userId && userId !== "ALL") {
        clauses.push("t.user_id = ?");
        params.push(userId);
      }
      if (from) {
        clauses.push("t.created_at >= ?");
        params.push(from);
      }
      if (to) {
        clauses.push("t.created_at <= ?");
        params.push(to);
      }
      const normalizedStatus = String(status || "ALL").toUpperCase();
      if (VALID_FILTER_STATUSES.has(normalizedStatus) && normalizedStatus !== "ALL") {
        clauses.push("t.status = ?");
        params.push(normalizedStatus);
      }
      const search = String(q || "").trim();
      if (search) {
        const like = `%${search}%`;
        clauses.push(
          "(t.phone_number LIKE ? OR COALESCE(t.mpesa_receipt_number, '') LIKE ? OR COALESCE(t.slot_label, '') LIKE ? OR COALESCE(t.reference, '') LIKE ? OR COALESCE(u.full_name, '') LIKE ? OR COALESCE(u.email, '') LIKE ?)"
        );
        params.push(like, like, like, like, like, like);
      }
      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const countRow = db
        .prepare(`SELECT COUNT(*) AS total FROM transactions t LEFT JOIN users u ON u.id = t.user_id ${whereSql}`)
        .get(...params);
      const total = Number(countRow?.total || 0);
      const totalPages = Math.max(1, Math.ceil(total / safePageSize));
      const safePage = Math.min(Math.max(Number(page) || 1, 1), totalPages);
      const offset = (safePage - 1) * safePageSize;

      const items = db
        .prepare(
          `SELECT t.*, u.full_name AS user_name, u.email AS user_email
           FROM transactions t
           LEFT JOIN users u ON u.id = t.user_id
           ${whereSql}
           ORDER BY t.created_at DESC, t.rowid DESC
           LIMIT ? OFFSET ?`
        )
        .all(...params, safePageSize, offset)
        .map(normalizeTxRow);

      const sumWhere = buildFilterWhere("ALL", "", null, { from, to });
      const summary = db
        .prepare(
          `SELECT
            COUNT(*) AS total_count,
            COALESCE(SUM(CASE WHEN status = 'SUCCESS' THEN 1 ELSE 0 END), 0) AS success_count,
            COALESCE(SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END), 0) AS pending_count,
            COALESCE(SUM(CASE WHEN status IN ('FAILED', 'CANCELLED', 'TIMED_OUT') THEN 1 ELSE 0 END), 0) AS failed_count,
            COALESCE(SUM(CASE WHEN status = 'SUCCESS' THEN amount ELSE 0 END), 0) AS total_collected
           FROM transactions ${sumWhere.whereSql}`
        )
        .get(...sumWhere.params);

      return {
        items,
        total,
        page: safePage,
        pageSize: safePageSize,
        totalPages,
        summary
      };
    },

    async listAdminTransactionsForExport({ userId = "ALL", status = "ALL", q = "", from = "", to = "" } = {}) {
      const clauses = [];
      const params = [];
      if (userId && userId !== "ALL") {
        clauses.push("t.user_id = ?");
        params.push(userId);
      }
      if (from) {
        clauses.push("t.created_at >= ?");
        params.push(from);
      }
      if (to) {
        clauses.push("t.created_at <= ?");
        params.push(to);
      }
      const normalizedStatus = String(status || "ALL").toUpperCase();
      if (VALID_FILTER_STATUSES.has(normalizedStatus) && normalizedStatus !== "ALL") {
        clauses.push("t.status = ?");
        params.push(normalizedStatus);
      }
      const search = String(q || "").trim();
      if (search) {
        const like = `%${search}%`;
        clauses.push(
          "(t.phone_number LIKE ? OR COALESCE(t.mpesa_receipt_number, '') LIKE ? OR COALESCE(t.slot_label, '') LIKE ? OR COALESCE(t.reference, '') LIKE ? OR COALESCE(u.full_name, '') LIKE ? OR COALESCE(u.email, '') LIKE ?)"
        );
        params.push(like, like, like, like, like, like);
      }
      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      return db
        .prepare(
          `SELECT t.*, u.full_name AS user_name, u.email AS user_email
           FROM transactions t
           LEFT JOIN users u ON u.id = t.user_id
           ${whereSql}
           ORDER BY t.created_at DESC, t.rowid DESC
           LIMIT 5000`
        )
        .all(...params)
        .map(normalizeTxRow);
    },

    async listRecentCallbackLogs(limit = 50) {
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
      return db
        .prepare(
          `SELECT id, transaction_id, checkout_request_id, source_ip, outcome, received_at, raw_payload
           FROM callback_logs
           ORDER BY id DESC
           LIMIT ?`
        )
        .all(safeLimit)
        .map((r) => ({ ...r, id: Number(r.id) }));
    },

    async getShiftSummary({ from = "", to = "" } = {}) {
      const clauses = [];
      const params = [];
      if (from) {
        clauses.push("t.created_at >= ?");
        params.push(from);
      }
      if (to) {
        clauses.push("t.created_at <= ?");
        params.push(to);
      }
      const joinFilter = clauses.length > 0 ? `AND ${clauses.join(" AND ")}` : "";
      const rows = db
        .prepare(
          `SELECT
            u.id AS user_id,
            u.full_name,
            u.email,
            u.business_name,
            COUNT(t.id) AS tx_count,
            COALESCE(SUM(CASE WHEN t.status = 'SUCCESS' THEN 1 ELSE 0 END), 0) AS success_count,
            COALESCE(SUM(CASE WHEN t.status = 'PENDING' THEN 1 ELSE 0 END), 0) AS pending_count,
            COALESCE(SUM(CASE WHEN t.status IN ('FAILED', 'CANCELLED', 'TIMED_OUT') THEN 1 ELSE 0 END), 0) AS failed_count,
            COALESCE(SUM(CASE WHEN t.status = 'SUCCESS' THEN t.amount ELSE 0 END), 0) AS total_collected
           FROM users u
           LEFT JOIN transactions t ON t.user_id = u.id ${joinFilter}
           GROUP BY u.id
           ORDER BY total_collected DESC, u.created_at ASC`
        )
        .all(...params);
      const operators = rows.map((r) => ({
        user_id: r.user_id,
        full_name: r.full_name,
        email: r.email,
        business_name: r.business_name || "",
        tx_count: Number(r.tx_count || 0),
        success_count: Number(r.success_count || 0),
        pending_count: Number(r.pending_count || 0),
        failed_count: Number(r.failed_count || 0),
        total_collected: Number(r.total_collected || 0)
      }));
      const totals = operators.reduce(
        (acc, op) => {
          acc.tx_count += op.tx_count;
          acc.success_count += op.success_count;
          acc.pending_count += op.pending_count;
          acc.failed_count += op.failed_count;
          acc.total_collected += op.total_collected;
          return acc;
        },
        { tx_count: 0, success_count: 0, pending_count: 0, failed_count: 0, total_collected: 0 }
      );
      return { operators, totals };
    },

    async recordAuditLog({
      actorId = null,
      actorEmail = null,
      action,
      targetUserId = null,
      targetEmail = null,
      details = null,
      ipAddress = null
    }) {
      const now = new Date().toISOString();
      stmts.insertAuditLog.run(
        actorId || null,
        actorEmail || null,
        String(action || "unknown").slice(0, 64),
        targetUserId || null,
        targetEmail || null,
        details ? String(details).slice(0, 1000) : null,
        ipAddress ? String(ipAddress).slice(0, 64) : null,
        now
      );
    },

    async listAdminAuditLogs(limit = 50) {
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
      return stmts.listAuditLogs.all(safeLimit).map((r) => ({ ...r, id: Number(r.id) }));
    },

    async close() {
      db.close();
    }
  };
}
