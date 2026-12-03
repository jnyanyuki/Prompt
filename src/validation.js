export const TERMINAL_STATUSES = new Set([
  "SUCCESS",
  "FAILED",
  "CANCELLED",
  "TIMED_OUT"
]);

/**
 * Normalize Kenyan mobile money phone numbers into 2547XXXXXXXX / 2541XXXXXXXX.
 * Returns null when invalid.
 */
export function normalizePhone(raw) {
  if (raw === null || raw === undefined) return null;
  const digits = String(raw).replace(/\D/g, "");

  let normalized = digits;
  if (digits.startsWith("0") && digits.length === 10) {
    normalized = `254${digits.slice(1)}`;
  } else if ((digits.startsWith("7") || digits.startsWith("1")) && digits.length === 9) {
    normalized = `254${digits}`;
  }

  return /^254[17]\d{8}$/.test(normalized) ? normalized : null;
}

/**
 * Validate positive whole-number KES amounts (1 .. 250000).
 * Returns parsed integer or null.
 */
export function validateAmount(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "boolean") return null;
  const num = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isInteger(num) || num < 1 || num > 250000) {
    return null;
  }
  return num;
}

/**
 * Mask middle digits of a normalized phone number for display (e.g. 254712***678).
 */
export function maskPhone(phone) {
  const s = String(phone || "");
  if (s.length < 9) return s;
  return `${s.slice(0, 6)}***${s.slice(-3)}`;
}

/**
 * Map Safaricom Daraja ResultCode values to internal transaction statuses.
 */
export function mapResultCodeToStatus(resultCode) {
  const code = Number(resultCode);
  if (code === 0) return "SUCCESS";
  if (code === 1032) return "CANCELLED";
  if (code === 1037 || code === 1) return "TIMED_OUT";
  return "FAILED";
}

/**
 * Resolve an internal status from either a numeric resultCode or a gateway status string.
 */
export function resolveTransactionStatus({ resultCode, statusHint } = {}) {
  if (resultCode !== undefined && resultCode !== null && String(resultCode).trim() !== "") {
    return mapResultCodeToStatus(resultCode);
  }

  const hint = String(statusHint || "").trim().toUpperCase();
  switch (hint) {
    case "SUCCESS":
    case "COMPLETED":
    case "PAID":
      return "SUCCESS";
    case "CANCELLED":
    case "CANCELED":
      return "CANCELLED";
    case "TIMED_OUT":
    case "TIMEOUT":
    case "EXPIRED":
      return "TIMED_OUT";
    case "FAILED":
    case "ERROR":
      return "FAILED";
    case "PENDING":
      return "PENDING";
    default:
      return null;
  }
}

/**
 * Validate and normalize genuine alphanumeric M-Pesa receipt codes (e.g. TGR7XYZ890).
 * Rejects descriptive status notes such as "0 - The service request is processed successfully.".
 */
export function sanitizeMpesaReceipt(raw) {
  if (typeof raw !== "string") return null;
  const code = raw.trim().toUpperCase();
  if (!/^[A-Z0-9]{8,20}$/.test(code)) return null;
  if (!/[A-Z]/.test(code) || !/\d/.test(code)) return null;
  return code;
}

/**
 * Neutralize spreadsheet formula injection and format a single RFC 4180 CSV cell.
 */
export function escapeCsvCell(value) {
  let str = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function normalizeDateBound(raw, isEnd) {
  if (typeof raw !== "string") return "";
  const s = raw.trim();
  if (!s) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const iso = isEnd ? `${s}T23:59:59.999Z` : `${s}T00:00:00.000Z`;
    return Number.isFinite(Date.parse(iso)) ? iso : "";
  }
  const parsed = new Date(s);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : "";
}

/**
 * Normalize optional `from` / `to` date query parameters to ISO-8601 UTC bounds.
 */
export function parseDateRangeQuery(query) {
  return {
    from: normalizeDateBound(query?.from, false),
    to: normalizeDateBound(query?.to, true)
  };
}
