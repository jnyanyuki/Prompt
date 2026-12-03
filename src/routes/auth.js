import crypto from "node:crypto";
import express from "express";
import {
  clearSessionCookie,
  createRequireAuth,
  decryptSecret,
  encryptSecret,
  generateSessionToken,
  hashPassword,
  hashSessionToken,
  parseCookies,
  sanitizeUser,
  setSessionCookie,
  verifyDummyPassword,
  verifyPassword
} from "../auth.js";
import { createAuthRateLimiter } from "../security.js";
import { normalizePhone } from "../validation.js";
import { buildOtpauthUri, generateTotpSecret, verifyTotpCode } from "../totp.js";

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function validateEmail(raw) {
  if (typeof raw !== "string") return null;
  const email = raw.trim().toLowerCase();
  if (!email || email.length > 160 || !EMAIL_REGEX.test(email)) return null;
  return email;
}

export function validatePassword(raw) {
  if (typeof raw !== "string") return null;
  if (raw.length < 8 || raw.length > 128) return null;
  return raw;
}

export function validateFullName(raw) {
  if (typeof raw !== "string") return null;
  const name = raw.trim();
  if (name.length < 2 || name.length > 120) return null;
  return name;
}

export function validateBusinessName(raw) {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") return null;
  const name = raw.trim();
  if (name.length > 120) return null;
  return name;
}

function validatePromptLabels(raw) {
  if (!Array.isArray(raw) || raw.length !== 3) return null;
  const cleaned = [];
  for (const item of raw) {
    if (typeof item !== "string") return null;
    const label = item.trim();
    if (label.length < 1 || label.length > 24) return null;
    cleaned.push(label);
  }
  return cleaned;
}

async function issueUserSession({ req, res, config, repo, user }) {
  const token = generateSessionToken();
  const tokenHash = hashSessionToken(token);
  const expiresAt = new Date(Date.now() + config.sessionTtlMs).toISOString();
  const ua = String(req.header("user-agent") || "").slice(0, 256);
  const ip = String(req.ip || "").replace(/^::ffff:/, "").slice(0, 64);

  await repo.createSession({
    id: crypto.randomUUID(),
    user_id: user.id,
    token_hash: tokenHash,
    user_agent: ua,
    ip_address: ip,
    expires_at: expiresAt
  });

  setSessionCookie(req, res, token, config.sessionTtlMs);
}

/**
 * Create authentication routes (/api/auth/*).
 */
export function createAuthRouter({ config, repo }) {
  const router = express.Router();
  const authLimiter = createAuthRateLimiter(config);
  const requireAuth = createRequireAuth(repo);

  router.post("/register", authLimiter, async (req, res, next) => {
    try {
      const email = validateEmail(req.body?.email);
      const password = validatePassword(req.body?.password);
      const fullName = validateFullName(req.body?.full_name);
      const businessName = validateBusinessName(req.body?.business_name);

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

      const isFirstUser = !config.adminEmail && (await repo.countUsers()) === 0;
      const passwordHash = await hashPassword(password);
      const userId = crypto.randomUUID();

      let user;
      try {
        user = await repo.createUser({
          id: userId,
          email,
          password_hash: passwordHash,
          full_name: fullName,
          business_name: businessName || null,
          phone_number: phoneNumber,
          role: isFirstUser ? "admin" : "user"
        });
      } catch (err) {
        if (err?.code === "23505" || /UNIQUE constraint failed/i.test(err?.message || "")) {
          return res.status(409).json({ error: "An account with this email already exists." });
        }
        throw err;
      }

      if (isFirstUser) {
        await repo.claimUnassignedTransactions(user.id);
      }

      await issueUserSession({ req, res, config, repo, user });
      const stats = await repo.getUserStats(user.id);
      return res.status(201).json({ user: sanitizeUser(user), stats });
    } catch (err) {
      return next(err);
    }
  });

  router.post("/login", authLimiter, async (req, res, next) => {
    try {
      const email = validateEmail(req.body?.email);
      const password = typeof req.body?.password === "string" ? req.body.password : "";

      if (!email || !password) {
        return res.status(400).json({ error: "Email and password are required." });
      }

      const user = await repo.findUserByEmail(email);
      if (!user) {
        await verifyDummyPassword(password);
        return res.status(401).json({ error: "Invalid email or password." });
      }

      const ok = await verifyPassword(password, user.password_hash);
      if (!ok) {
        return res.status(401).json({ error: "Invalid email or password." });
      }

      if (user.is_active === false || user.is_active === 0) {
        return res.status(403).json({ error: "Account is suspended. Contact an administrator." });
      }

      if (user.totp_enabled && user.totp_secret_enc) {
        const totpCode = typeof req.body?.totp_code === "string" ? req.body.totp_code.trim() : "";
        if (!totpCode) {
          return res.status(200).json({ requires_totp: true });
        }
        const secret = decryptSecret(config, user.totp_secret_enc);
        if (!secret || !verifyTotpCode(secret, totpCode)) {
          return res.status(401).json({
            error: "Invalid authenticator code.",
            requires_totp: true
          });
        }
      }

      await issueUserSession({ req, res, config, repo, user });
      const stats = await repo.getUserStats(user.id);
      return res.status(200).json({ user: sanitizeUser(user), stats });
    } catch (err) {
      return next(err);
    }
  });

  router.post("/logout", async (req, res, next) => {
    try {
      const cookies = parseCookies(req);
      if (cookies.sid) {
        await repo.deleteSessionByTokenHash(hashSessionToken(cookies.sid));
      }
      clearSessionCookie(req, res);
      return res.status(200).json({ ok: true });
    } catch (err) {
      return next(err);
    }
  });

  router.get("/me", requireAuth, async (req, res, next) => {
    try {
      const stats = await repo.getUserStats(req.user.id);
      return res.status(200).json({ user: req.user, stats });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

/**
 * Create profile management routes (/api/profile/*).
 */
export function createProfileRouter({ config, repo }) {
  const router = express.Router();
  const requireAuth = createRequireAuth(repo);

  router.use(requireAuth);

  router.patch("/", async (req, res, next) => {
    try {
      const fullName = validateFullName(req.body?.full_name);
      const businessName = validateBusinessName(req.body?.business_name);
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

      let promptLabels = req.user.prompt_labels;
      if (req.body?.prompt_labels !== undefined) {
        const parsedLabels = validatePromptLabels(req.body.prompt_labels);
        if (!parsedLabels) {
          return res.status(400).json({
            error: "Provide 3 prompt labels, each between 1 and 24 characters."
          });
        }
        promptLabels = parsedLabels;
      }

      const updated = await repo.updateUserProfile(req.user.id, {
        full_name: fullName,
        business_name: businessName || null,
        phone_number: phoneNumber,
        prompt_labels_json: JSON.stringify(promptLabels)
      });

      return res.status(200).json({ user: sanitizeUser(updated) });
    } catch (err) {
      return next(err);
    }
  });

  router.put("/gateway-key", async (req, res, next) => {
    try {
      const shouldClear = req.body?.clear === true;
      const rawKey = typeof req.body?.api_key === "string" ? req.body.api_key.trim() : "";

      if (shouldClear || !rawKey) {
        const updated = await repo.updateUserGatewayKey(req.user.id, {
          gateway_api_key_enc: null,
          gateway_key_last4: null
        });
        return res.status(200).json({ user: sanitizeUser(updated) });
      }

      if (rawKey.length < 8 || rawKey.length > 256 || /\s/.test(rawKey)) {
        return res.status(400).json({
          error: "Merchant API key must be 8–256 non-whitespace characters."
        });
      }

      const encrypted = encryptSecret(config, rawKey);
      const updated = await repo.updateUserGatewayKey(req.user.id, {
        gateway_api_key_enc: encrypted,
        gateway_key_last4: rawKey.slice(-4)
      });

      return res.status(200).json({ user: sanitizeUser(updated) });
    } catch (err) {
      return next(err);
    }
  });

  router.put("/password", async (req, res, next) => {
    try {
      const currentPassword =
        typeof req.body?.current_password === "string" ? req.body.current_password : "";
      const newPassword = validatePassword(req.body?.new_password);

      if (!currentPassword) {
        return res.status(400).json({ error: "Current password is required." });
      }
      if (!newPassword) {
        return res.status(400).json({ error: "New password must be between 8 and 128 characters." });
      }

      const user = await repo.findUserById(req.user.id);
      if (!user) {
        return res.status(404).json({ error: "User not found." });
      }

      const matches = await verifyPassword(currentPassword, user.password_hash);
      if (!matches) {
        return res.status(400).json({ error: "Current password is incorrect." });
      }

      const nextHash = await hashPassword(newPassword);
      await repo.updateUserPassword(req.user.id, nextHash);
      await repo.deleteOtherUserSessions(req.user.id, req.sessionId);

      return res.status(200).json({ ok: true });
    } catch (err) {
      return next(err);
    }
  });

  router.get("/sessions", async (req, res, next) => {
    try {
      const rows = await repo.listUserSessions(req.user.id);
      const sessions = rows.map((s) => ({
        ...s,
        is_current: s.id === req.sessionId
      }));
      return res.status(200).json({ sessions });
    } catch (err) {
      return next(err);
    }
  });

  router.delete("/sessions/:id", async (req, res, next) => {
    try {
      const deleted = await repo.deleteUserSessionById(req.user.id, req.params.id);
      if (!deleted) {
        return res.status(404).json({ error: "Session not found." });
      }
      const revokedCurrent = req.params.id === req.sessionId;
      if (revokedCurrent) {
        clearSessionCookie(req, res);
      }
      return res.status(200).json({ ok: true, revoked_current: revokedCurrent });
    } catch (err) {
      return next(err);
    }
  });

  router.post("/2fa/setup", async (req, res, next) => {
    try {
      const secret = generateTotpSecret();
      const encrypted = encryptSecret(config, secret);
      await repo.updateUserTotp(req.user.id, {
        totp_secret_enc: encrypted,
        totp_enabled: false
      });
      const otpauthUri = buildOtpauthUri({
        issuer: req.user.business_name || "STK Payment Console",
        accountName: req.user.email,
        secret
      });
      return res.status(200).json({ secret, otpauth_uri: otpauthUri });
    } catch (err) {
      return next(err);
    }
  });

  router.post("/2fa/verify", async (req, res, next) => {
    try {
      const code = typeof req.body?.code === "string" ? req.body.code.trim() : "";
      const user = await repo.findUserById(req.user.id);
      if (!user || !user.totp_secret_enc) {
        return res.status(400).json({ error: "Initialize 2FA setup first." });
      }
      const secret = decryptSecret(config, user.totp_secret_enc);
      if (!secret || !verifyTotpCode(secret, code)) {
        return res.status(400).json({ error: "Invalid 6-digit verification code." });
      }
      const updated = await repo.updateUserTotp(req.user.id, {
        totp_secret_enc: user.totp_secret_enc,
        totp_enabled: true
      });
      return res.status(200).json({ user: sanitizeUser(updated) });
    } catch (err) {
      return next(err);
    }
  });

  router.post("/2fa/disable", async (req, res, next) => {
    try {
      const currentPassword =
        typeof req.body?.current_password === "string" ? req.body.current_password : "";
      const code = typeof req.body?.code === "string" ? req.body.code.trim() : "";
      const user = await repo.findUserById(req.user.id);
      if (!user) {
        return res.status(404).json({ error: "User not found." });
      }
      const pwMatches = await verifyPassword(currentPassword, user.password_hash);
      if (!pwMatches) {
        return res.status(400).json({ error: "Current password is incorrect." });
      }
      if (user.totp_enabled && user.totp_secret_enc) {
        const secret = decryptSecret(config, user.totp_secret_enc);
        if (!secret || !verifyTotpCode(secret, code)) {
          return res.status(400).json({ error: "Invalid 6-digit authenticator code." });
        }
      }
      const updated = await repo.updateUserTotp(req.user.id, {
        totp_secret_enc: null,
        totp_enabled: false
      });
      return res.status(200).json({ user: sanitizeUser(updated) });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}
