import crypto from "node:crypto";
import express from "express";
import {
  createRequireAuth,
  hashPassword,
  requireAdmin,
  sanitizeUser
} from "../auth.js";
import {
  validateBusinessName,
  validateEmail,
  validateFullName,
  validatePassword
} from "./auth.js";
import { escapeCsvCell, normalizePhone, parseDateRangeQuery } from "../validation.js";

function clientIp(req) {
  return String(req.ip || "").replace(/^::ffff:/, "").slice(0, 64);
}

/**
 * Create Admin Panel routes (/api/admin/*) protected by session auth and admin RBAC.
 */
export function createAdminRouter({ repo }) {
  const router = express.Router();
  const requireAuth = createRequireAuth(repo);

  router.use(requireAuth, requireAdmin);

  router.get("/overview", async (_req, res, next) => {
    try {
      const now = new Date();
      const todayStart = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0)
      ).toISOString();
      const overview = await repo.getAdminOverview(todayStart);
      return res.status(200).json(overview);
    } catch (err) {
      return next(err);
    }
  });

  router.get("/users", async (req, res, next) => {
    try {
      const q = typeof req.query.q === "string" ? req.query.q : "";
      const rows = await repo.listUsersWithStats({ q });
      const users = rows.map((row) => ({
        ...sanitizeUser(row),
        tx_count: Number(row.tx_count || 0),
        success_count: Number(row.success_count || 0),
        total_collected: Number(row.total_collected || 0)
      }));
      return res.status(200).json({ users });
    } catch (err) {
      return next(err);
    }
  });

  router.post("/users", async (req, res, next) => {
    try {
      const email = validateEmail(req.body?.email);
      const password = validatePassword(req.body?.password);
      const fullName = validateFullName(req.body?.full_name);
      const businessName = validateBusinessName(req.body?.business_name);
      const role = req.body?.role === "admin" ? "admin" : "user";

      if (!email) {
        return res.status(400).json({ error: "Enter a valid email address." });
      }
      if (!password) {
        return res.status(400).json({ error: "Password must be between 8 and 128 characters." });
      }
      if (!fullName) {
        return res.status(400).json({ error: "Full name must be between 2 and 120 characters." });
      }
      if (businessName === null) {
        return res.status(400).json({ error: "Business name must be 120 characters or fewer." });
      }

      let phoneNumber = null;
      const rawPhone = typeof req.body?.phone_number === "string" ? req.body.phone_number.trim() : "";
      if (rawPhone) {
        phoneNumber = normalizePhone(rawPhone);
        if (!phoneNumber) {
          return res.status(400).json({
            error: "Enter a valid Kenyan phone number (e.g. 0712345678) or leave it blank."
          });
        }
      }

      const existing = await repo.findUserByEmail(email);
      if (existing) {
        return res.status(409).json({ error: "An account with this email already exists." });
      }

      const passwordHash = await hashPassword(password);
      const created = await repo.createUser({
        id: crypto.randomUUID(),
        email,
        password_hash: passwordHash,
        full_name: fullName,
        business_name: businessName || null,
        phone_number: phoneNumber,
        role
      });

      await repo.recordAuditLog({
        actorId: req.user.id,
        actorEmail: req.user.email,
        action: "create_user",
        targetUserId: created.id,
        targetEmail: created.email,
        details: `role=${created.role}`,
        ipAddress: clientIp(req)
      });

      return res.status(201).json({ user: sanitizeUser(created) });
    } catch (err) {
      if (err?.code === "23505" || /UNIQUE constraint failed/i.test(err?.message || "")) {
        return res.status(409).json({ error: "An account with this email already exists." });
      }
      return next(err);
    }
  });

  router.patch("/users/:id", async (req, res, next) => {
    try {
      const target = await repo.findUserById(req.params.id);
      if (!target) {
        return res.status(404).json({ error: "User not found." });
      }

      const hasRole = req.body?.role !== undefined;
      const hasActive = req.body?.is_active !== undefined;

      if (!hasRole && !hasActive) {
        return res.status(400).json({ error: "Provide role or is_active to update." });
      }

      let nextRole;
      if (hasRole) {
        if (req.body.role !== "admin" && req.body.role !== "user") {
          return res.status(400).json({ error: "Role must be either admin or user." });
        }
        nextRole = req.body.role;
      }

      let nextActive;
      if (hasActive) {
        if (typeof req.body.is_active !== "boolean") {
          return res.status(400).json({ error: "is_active must be a boolean." });
        }
        nextActive = req.body.is_active;
      }

      if (target.id === req.user.id && (nextRole === "user" || nextActive === false)) {
        return res.status(400).json({
          error: "You cannot demote or suspend your own admin account."
        });
      }

      const isCurrentlyActiveAdmin =
        target.role === "admin" && target.is_active !== false && target.is_active !== 0;
      const wouldRemoveAdmin = nextRole === "user" || nextActive === false;

      if (isCurrentlyActiveAdmin && wouldRemoveAdmin) {
        const activeAdminCount = await repo.countActiveAdmins();
        if (activeAdminCount <= 1) {
          return res.status(400).json({
            error: "Cannot demote or suspend the last active admin."
          });
        }
      }

      const updated = await repo.updateUserAdminFields(target.id, {
        role: nextRole,
        is_active: nextActive
      });

      if (nextActive === false) {
        await repo.deleteAllUserSessions(target.id);
      }

      await repo.recordAuditLog({
        actorId: req.user.id,
        actorEmail: req.user.email,
        action: hasActive && !hasRole ? (nextActive ? "reactivate_user" : "suspend_user") : "update_user",
        targetUserId: updated.id,
        targetEmail: updated.email,
        details: `role=${target.role}->${updated.role}, active=${updated.is_active !== false && updated.is_active !== 0}`,
        ipAddress: clientIp(req)
      });

      return res.status(200).json({ user: sanitizeUser(updated) });
    } catch (err) {
      return next(err);
    }
  });

  router.post("/users/:id/reset-password", async (req, res, next) => {
    try {
      const target = await repo.findUserById(req.params.id);
      if (!target) {
        return res.status(404).json({ error: "User not found." });
      }

      const newPassword = validatePassword(req.body?.new_password);
      if (!newPassword) {
        return res.status(400).json({
          error: "New password must be between 8 and 128 characters."
        });
      }

      const passwordHash = await hashPassword(newPassword);
      await repo.updateUserPassword(target.id, passwordHash);

      if (target.id === req.user.id) {
        await repo.deleteOtherUserSessions(target.id, req.sessionId);
      } else {
        await repo.deleteAllUserSessions(target.id);
      }

      await repo.recordAuditLog({
        actorId: req.user.id,
        actorEmail: req.user.email,
        action: "reset_password",
        targetUserId: target.id,
        targetEmail: target.email,
        details: "Password reset and sessions revoked",
        ipAddress: clientIp(req)
      });

      return res.status(200).json({ ok: true });
    } catch (err) {
      return next(err);
    }
  });

  router.get("/transactions", async (req, res, next) => {
    try {
      const userId = typeof req.query.userId === "string" ? req.query.userId : "ALL";
      const status = typeof req.query.status === "string" ? req.query.status : "ALL";
      const q = typeof req.query.q === "string" ? req.query.q : "";
      const { from, to } = parseDateRangeQuery(req.query);
      const page = Number(req.query.page || 1);
      const pageSize = Number(req.query.pageSize || 15);

      const result = await repo.listAdminTransactions({ userId, status, q, from, to, page, pageSize });
      return res.status(200).json(result);
    } catch (err) {
      return next(err);
    }
  });

  router.get("/transactions/export", async (req, res, next) => {
    try {
      const userId = typeof req.query.userId === "string" ? req.query.userId : "ALL";
      const status = typeof req.query.status === "string" ? req.query.status : "ALL";
      const q = typeof req.query.q === "string" ? req.query.q : "";
      const { from, to } = parseDateRangeQuery(req.query);

      const rows = await repo.listAdminTransactionsForExport({ userId, status, q, from, to });

      await repo.recordAuditLog({
        actorId: req.user.id,
        actorEmail: req.user.email,
        action: "export_csv",
        details: `rows=${rows.length}, status=${status}, userId=${userId}`,
        ipAddress: clientIp(req)
      });

      const headers = [
        "id",
        "created_at",
        "user_name",
        "user_email",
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
      res.setHeader("Content-Disposition", 'attachment; filename="all-transactions.csv"');
      return res.status(200).send(lines.join("\r\n"));
    } catch (err) {
      return next(err);
    }
  });

  router.get("/shift-summary", async (req, res, next) => {
    try {
      const { from, to } = parseDateRangeQuery(req.query);
      const summary = await repo.getShiftSummary({ from, to });
      return res.status(200).json({ from: from || null, to: to || null, ...summary });
    } catch (err) {
      return next(err);
    }
  });

  router.get("/audit-logs", async (req, res, next) => {
    try {
      const limit = Number(req.query.limit || 50);
      const logs = await repo.listAdminAuditLogs(limit);
      return res.status(200).json({ logs });
    } catch (err) {
      return next(err);
    }
  });

  router.get("/callbacks", async (req, res, next) => {
    try {
      const limit = Number(req.query.limit || 50);
      const logs = await repo.listRecentCallbackLogs(limit);
      return res.status(200).json({ logs });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

