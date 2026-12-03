import crypto from "node:crypto";

const DEFAULT_PROMPT_LABELS = ["Prompt 1", "Prompt 2", "Prompt 3"];
const SCRYPT_KEYLEN = 64;
const DUMMY_PASSWORD_HASH =
  "scrypt$00112233445566778899aabbccddeeff$" + "00".repeat(SCRYPT_KEYLEN);

function scryptAsync(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, SCRYPT_KEYLEN, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

/**
 * Hash a password using scrypt with a 16-byte random salt.
 */
export async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = await scryptAsync(String(password), salt);
  return `scrypt$${salt}$${derived.toString("hex")}`;
}

/**
 * Verify a candidate password against a stored scrypt hash in constant time.
 */
export async function verifyPassword(password, storedHash) {
  const parts = String(storedHash || "").split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") {
    await scryptAsync(String(password || ""), "00112233445566778899aabbccddeeff");
    return false;
  }

  const [, salt, hashHex] = parts;
  const expected = Buffer.from(hashHex, "hex");
  const derived = await scryptAsync(String(password || ""), salt);
  if (expected.length !== derived.length) {
    crypto.timingSafeEqual(derived, derived);
    return false;
  }
  return crypto.timingSafeEqual(expected, derived);
}

/**
 * Perform constant-time scrypt work when a login email does not exist.
 */
export async function verifyDummyPassword(password) {
  await verifyPassword(password, DUMMY_PASSWORD_HASH);
  return false;
}

export function generateSessionToken() {
  return crypto.randomBytes(32).toString("base64url");
}

export function hashSessionToken(token) {
  return crypto.createHash("sha256").update(String(token || "")).digest("hex");
}

function deriveEncryptionKey(config) {
  const seed =
    config.profileEncryptionKey || `${config.callbackAuthToken || "default"}:profile-enc-key`;
  return crypto.createHash("sha256").update(seed).digest();
}

/**
 * Encrypt a sensitive per-profile API key using AES-256-GCM.
 */
export function encryptSecret(config, plaintext) {
  if (!plaintext) return null;
  const key = deriveEncryptionKey(config);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
}

/**
 * Decrypt a stored AES-256-GCM encrypted profile secret.
 */
export function decryptSecret(config, ciphertext) {
  if (!ciphertext || typeof ciphertext !== "string") return null;
  const parts = ciphertext.split(":");
  if (parts.length !== 4 || parts[0] !== "v1") return null;

  const [, ivHex, tagHex, dataHex] = parts;
  const key = deriveEncryptionKey(config);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, "hex")),
    decipher.final()
  ]);
  return decrypted.toString("utf8");
}

export function parseCookies(req) {
  const header = req.headers?.cookie;
  const result = {};
  if (!header || typeof header !== "string") return result;

  for (const part of header.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key) {
      try {
        result[key] = decodeURIComponent(val);
      } catch {
        result[key] = val;
      }
    }
  }
  return result;
}

export function setSessionCookie(req, res, token, ttlMs) {
  const maxAgeSec = Math.max(1, Math.floor(ttlMs / 1000));
  const isHttps = req.secure || req.header("x-forwarded-proto") === "https";
  const parts = [
    `sid=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSec}`
  ];
  if (isHttps) parts.push("Secure");
  res.setHeader("Set-Cookie", parts.join("; "));
}

export function clearSessionCookie(req, res) {
  const isHttps = req.secure || req.header("x-forwarded-proto") === "https";
  const parts = [
    "sid=",
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0"
  ];
  if (isHttps) parts.push("Secure");
  res.setHeader("Set-Cookie", parts.join("; "));
}

export function parsePromptLabels(rawJson) {
  if (typeof rawJson === "string") {
    try {
      const parsed = JSON.parse(rawJson);
      if (Array.isArray(parsed) && parsed.length === 3) {
        return parsed.map((label, idx) => {
          const s = String(label || "").trim().slice(0, 24);
          return s || DEFAULT_PROMPT_LABELS[idx];
        });
      }
    } catch {
      // Fallback to defaults
    }
  }
  return [...DEFAULT_PROMPT_LABELS];
}

/**
 * Strip sensitive credential fields and normalize a user profile row for API responses.
 */
export function sanitizeUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    full_name: row.full_name,
    business_name: row.business_name || "",
    phone_number: row.phone_number || "",
    role: row.role || "user",
    is_active: row.is_active !== false && row.is_active !== 0,
    prompt_labels: parsePromptLabels(row.prompt_labels_json),
    has_custom_api_key: Boolean(row.gateway_api_key_enc),
    gateway_key_last4: row.gateway_key_last4 || null,
    totp_enabled: Boolean(row.totp_enabled),
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at
  };
}

/**
 * Middleware requiring a valid authenticated session cookie (`sid`).
 */
export function createRequireAuth(repo) {
  return async (req, res, next) => {
    try {
      const cookies = parseCookies(req);
      const token = cookies.sid;
      if (!token) {
        return res.status(401).json({ error: "Authentication required" });
      }

      const tokenHash = hashSessionToken(token);
      const sessionRow = await repo.findSessionWithUser(tokenHash);
      if (!sessionRow) {
        clearSessionCookie(req, res);
        return res.status(401).json({ error: "Authentication required" });
      }

      const expiresMs = new Date(sessionRow.session_expires_at).getTime();
      if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
        await repo.deleteSessionByTokenHash(tokenHash).catch(() => { });
        clearSessionCookie(req, res);
        return res.status(401).json({ error: "Session expired. Please sign in again." });
      }

      if (sessionRow.is_active === false || sessionRow.is_active === 0) {
        await repo.deleteSessionByTokenHash(tokenHash).catch(() => { });
        clearSessionCookie(req, res);
        return res.status(403).json({ error: "Account is suspended. Contact an administrator." });
      }

      req.user = sanitizeUser(sessionRow);
      req.sessionId = sessionRow.session_id;
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

/**
 * Middleware requiring the authenticated user to hold the `admin` role.
 */
export function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== "admin") {
    return res.status(403).json({ error: "Admin access required" });
  }
  return next();
}

const ADMIN_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/**
 * Bootstrap or ensure an active admin account from environment variables without overwriting
 * an existing admin's rotated password.
 */
export async function bootstrapAdminFromEnv({ config, repo }) {
  if (!config?.adminEmail || !config?.adminPassword) {
    return { action: "skipped", user: null };
  }

  if (config.adminEmail.length > 160 || !ADMIN_EMAIL_REGEX.test(config.adminEmail)) {
    throw new Error("Invalid ADMIN_EMAIL configured in environment.");
  }
  if (config.adminPassword.length < 8 || config.adminPassword.length > 128) {
    throw new Error("Invalid ADMIN_PASSWORD length: expected between 8 and 128 characters.");
  }

  const fullName =
    config.adminName && config.adminName.length >= 2 && config.adminName.length <= 120
      ? config.adminName
      : "Platform Administrator";

  const existing = await repo.findUserByEmail(config.adminEmail);
  if (existing) {
    if (existing.role !== "admin" || existing.is_active === false || existing.is_active === 0) {
      const promoted = await repo.updateUserAdminFields(existing.id, {
        role: "admin",
        is_active: true
      });
      return { action: "promoted", user: sanitizeUser(promoted) };
    }
    return { action: "unchanged", user: sanitizeUser(existing) };
  }

  const hadNoUsers = (await repo.countUsers()) === 0;
  const passwordHash = await hashPassword(config.adminPassword);

  let created;
  try {
    created = await repo.createUser({
      id: crypto.randomUUID(),
      email: config.adminEmail,
      password_hash: passwordHash,
      full_name: fullName,
      business_name: "Admin Console",
      phone_number: null,
      role: "admin"
    });
  } catch (err) {
    if (err?.code === "23505" || /UNIQUE constraint failed/i.test(err?.message || "")) {
      const raced = await repo.findUserByEmail(config.adminEmail);
      return { action: "unchanged", user: sanitizeUser(raced) };
    }
    throw err;
  }

  if (hadNoUsers && created) {
    await repo.claimUnassignedTransactions(created.id);
  }

  return { action: "created", user: sanitizeUser(created) };
}
