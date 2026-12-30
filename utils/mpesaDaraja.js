const crypto = require("crypto");
const fs = require("fs");

const PRODUCTION_BASE_URL = "https://api.safaricom.co.ke";
const SANDBOX_BASE_URL = "https://sandbox.safaricom.co.ke";

// Cache OAuth token in memory until 60s before expiry
let tokenCache = {
  value: null,
  expiresAt: 0,
  cacheKey: null,
};

function getMpesaConfig() {
  const envRaw = String(process.env.MPESA_ENV || (process.env.NODE_ENV === "production" ? "production" : "sandbox"))
    .trim()
    .toLowerCase();
  const env = envRaw === "production" ? "production" : "sandbox";

  return {
    env,
    baseUrl: env === "production" ? PRODUCTION_BASE_URL : SANDBOX_BASE_URL,
    consumerKey: (process.env.MPESA_CONSUMER_KEY || "").trim(),
    consumerSecret: (process.env.MPESA_CONSUMER_SECRET || "").trim(),
    passkey: (process.env.MPESA_PASSKEY || "").trim(),
    storeNumber: (process.env.MPESA_STORE_NUMBER || "").trim(), // BusinessShortCode for Buy Goods
    tillNumber: (process.env.MPESA_TILL_NUMBER || "").trim(),   // PartyB for CustomerBuyGoodsOnline
    callbackUrl: (process.env.MPESA_CALLBACK_URL || "").trim(),
    callbackToken: (process.env.MPESA_CALLBACK_TOKEN || "").trim(),
    transactionType: (process.env.MPESA_TRANSACTION_TYPE || "CustomerBuyGoodsOnline").trim(),
  };
}

function isMpesaConfigured() {
  const cfg = getMpesaConfig();
  const missing = [];
  if (!cfg.consumerKey) missing.push("MPESA_CONSUMER_KEY");
  if (!cfg.consumerSecret) missing.push("MPESA_CONSUMER_SECRET");
  if (!cfg.passkey) missing.push("MPESA_PASSKEY");
  if (!cfg.storeNumber) missing.push("MPESA_STORE_NUMBER");
  if (!cfg.tillNumber) missing.push("MPESA_TILL_NUMBER");
  if (!cfg.callbackUrl) missing.push("MPESA_CALLBACK_URL");

  return {
    configured: missing.length === 0,
    missing,
  };
}

/**
 * Normalizes Kenyan phone numbers to Daraja MSISDN format: 2547XXXXXXXX or 2541XXXXXXXX.
 * Returns null if invalid.
 */
function normalizeKenyanPhone(input) {
  if (typeof input !== "string" && typeof input !== "number") return null;
  let digits = String(input).replace(/[\s\-()]/g, "");
  if (digits.startsWith("+")) digits = digits.slice(1);

  if (/^0[17]\d{8}$/.test(digits)) {
    digits = `254${digits.slice(1)}`;
  } else if (/^[17]\d{8}$/.test(digits)) {
    digits = `254${digits}`;
  } else if (!/^254[17]\d{8}$/.test(digits)) {
    return null;
  }

  return digits;
}

/**
 * Formats timestamp as YYYYMMDDHHmmss in EAT (Africa/Nairobi, UTC+3).
 */
function formatTimestampEAT(date = new Date()) {
  const eatMs = date.getTime() + 3 * 60 * 60 * 1000;
  const d = new Date(eatMs);
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${d.getUTCFullYear()}` +
    `${pad(d.getUTCMonth() + 1)}` +
    `${pad(d.getUTCDate())}` +
    `${pad(d.getUTCHours())}` +
    `${pad(d.getUTCMinutes())}` +
    `${pad(d.getUTCSeconds())}`
  );
}

/**
 * Builds Daraja STK Password using BusinessShortCode (Store Number) + Passkey + Timestamp.
 */
function buildStkPassword(businessShortCode, passkey, timestamp) {
  return Buffer.from(`${businessShortCode}${passkey}${timestamp}`).toString("base64");
}

function sanitizeAccountReference(value) {
  const cleaned = String(value || "")
    .replace(/[^A-Za-z0-9]/g, "")
    .toUpperCase()
    .slice(0, 12);
  return cleaned || "CHAMASMART";
}

function sanitizeTransactionDesc(value) {
  const cleaned = String(value || "")
    .replace(/[^A-Za-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 13);
  return cleaned || "Contribution";
}

function buildEffectiveCallbackUrl(cfg) {
  if (!cfg.callbackToken) return cfg.callbackUrl;
  const separator = cfg.callbackUrl.includes("?") ? "&" : "?";
  return `${cfg.callbackUrl}${separator}token=${encodeURIComponent(cfg.callbackToken)}`;
}

function verifyCallbackToken(providedToken) {
  const cfg = getMpesaConfig();
  if (!cfg.callbackToken) return true;
  if (typeof providedToken !== "string" || !providedToken) return false;

  const expected = Buffer.from(cfg.callbackToken, "utf8");
  const actual = Buffer.from(providedToken, "utf8");
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

function parseCallbackMetadata(metadataItems = []) {
  const map = {};
  if (!Array.isArray(metadataItems)) return map;

  for (const item of metadataItems) {
    if (item && item.Name) {
      map[item.Name] = item.Value;
    }
  }

  return {
    amount: map.Amount !== undefined ? Number(map.Amount) : null,
    mpesaReceiptNumber: map.MpesaReceiptNumber ? String(map.MpesaReceiptNumber).trim() : null,
    transactionDate: map.TransactionDate !== undefined ? String(map.TransactionDate) : null,
    phoneNumber: map.PhoneNumber !== undefined ? String(map.PhoneNumber) : null,
  };
}

async function getAccessToken() {
  const cfg = getMpesaConfig();
  const status = isMpesaConfigured();
  if (!status.configured) {
    const err = new Error(`M-Pesa Daraja API is not configured. Missing: ${status.missing.join(", ")}`);
    err.statusCode = 503;
    err.code = "MPESA_NOT_CONFIGURED";
    throw err;
  }

  const cacheKey = `${cfg.env}:${cfg.consumerKey}`;
  if (tokenCache.value && tokenCache.cacheKey === cacheKey && Date.now() < tokenCache.expiresAt) {
    return tokenCache.value;
  }

  const basicAuth = Buffer.from(`${cfg.consumerKey}:${cfg.consumerSecret}`).toString("base64");
  const response = await fetch(`${cfg.baseUrl}/oauth/v1/generate?grant_type=client_credentials`, {
    method: "GET",
    headers: {
      Authorization: `Basic ${basicAuth}`,
    },
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) {
    const err = new Error(data.errorMessage || "Failed to authenticate with Safaricom Daraja API.");
    err.statusCode = 502;
    err.darajaResponse = data;
    throw err;
  }

  const expiresInSec = Number(data.expires_in) || 3599;
  tokenCache = {
    value: data.access_token,
    cacheKey,
    expiresAt: Date.now() + Math.max(60, expiresInSec - 60) * 1000,
  };

  return data.access_token;
}

/**
 * Initiates Lipa Na M-Pesa Online STK Push for Buy Goods Till (CustomerBuyGoodsOnline).
 * BusinessShortCode = Store Number, PartyB = Till Number.
 */
async function initiateStkPush({ phoneNumber, amount, accountReference, transactionDesc }) {
  const cfg = getMpesaConfig();
  const accessToken = await getAccessToken();
  const timestamp = formatTimestampEAT();
  const password = buildStkPassword(cfg.storeNumber, cfg.passkey, timestamp);

  const payload = {
    BusinessShortCode: cfg.storeNumber,
    Password: password,
    Timestamp: timestamp,
    TransactionType: cfg.transactionType,
    Amount: Math.round(Number(amount)),
    PartyA: phoneNumber,
    PartyB: cfg.tillNumber,
    PhoneNumber: phoneNumber,
    CallBackURL: buildEffectiveCallbackUrl(cfg),
    AccountReference: sanitizeAccountReference(accountReference),
    TransactionDesc: sanitizeTransactionDesc(transactionDesc),
  };

  const response = await fetch(`${cfg.baseUrl}/mpesa/stkpush/v1/processrequest`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok || String(data.ResponseCode) !== "0") {
    const err = new Error(
      data.errorMessage || data.ResponseDescription || "Failed to initiate M-Pesa STK Push."
    );
    err.statusCode = 502;
    err.darajaResponse = data;
    throw err;
  }

  return {
    merchantRequestId: data.MerchantRequestID,
    checkoutRequestId: data.CheckoutRequestID,
    responseCode: data.ResponseCode,
    responseDescription: data.ResponseDescription,
    customerMessage: data.CustomerMessage,
    payloadSummary: {
      transactionType: payload.TransactionType,
      businessShortCode: payload.BusinessShortCode,
      partyB: payload.PartyB,
      accountReference: payload.AccountReference,
      transactionDesc: payload.TransactionDesc,
    },
  };
}

/**
 * Queries Safaricom Daraja for the status of an STK Push request.
 */
async function queryStkPushStatus(checkoutRequestId) {
  const cfg = getMpesaConfig();
  const accessToken = await getAccessToken();
  const timestamp = formatTimestampEAT();
  const password = buildStkPassword(cfg.storeNumber, cfg.passkey, timestamp);

  const response = await fetch(`${cfg.baseUrl}/mpesa/stkpushquery/v1/query`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      BusinessShortCode: cfg.storeNumber,
      Password: password,
      Timestamp: timestamp,
      CheckoutRequestID: checkoutRequestId,
    }),
  });

  const data = await response.json().catch(() => ({}));
  return {
    ok: response.ok,
    data,
  };
}

// ── C2B v2 & Account Balance v1 Helpers ──────────────────────────────────────

function deriveApiOrigin(callbackUrl) {
  if (!callbackUrl) return "";
  try {
    return new URL(callbackUrl).origin;
  } catch {
    return "";
  }
}

function appendToken(url, token) {
  if (!url || !token) return url;
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}token=${encodeURIComponent(token)}`;
}

/**
 * Appends secret token as a clean URL path segment instead of a query string,
 * because Safaricom Daraja C2B v2 strips query strings from registered URLs.
 */
function appendPathToken(url, token) {
  if (!url || !token) return url;
  const base = url.split("?")[0].replace(/\/+$/, "");
  return `${base}/${encodeURIComponent(token)}`;
}

function getC2bConfig() {
  const base = getMpesaConfig();
  const origin = deriveApiOrigin(base.callbackUrl);

  return {
    ...base,
    c2bShortCode: (process.env.MPESA_C2B_SHORTCODE || base.storeNumber || "").trim(),
    c2bResponseType: (process.env.MPESA_C2B_RESPONSE_TYPE || "Completed").trim(),
    validationUrl: (
      process.env.MPESA_C2B_VALIDATION_URL ||
      (origin ? `${origin}/api/payments/c2b/validate` : "")
    ).trim(),
    confirmationUrl: (
      process.env.MPESA_C2B_CONFIRMATION_URL ||
      (origin ? `${origin}/api/payments/c2b/confirm` : "")
    ).trim(),
    balanceResultUrl: (
      process.env.MPESA_BALANCE_RESULT_URL ||
      (origin ? `${origin}/api/payments/balance/result` : "")
    ).trim(),
    balanceTimeoutUrl: (
      process.env.MPESA_BALANCE_TIMEOUT_URL ||
      (origin ? `${origin}/api/payments/balance/timeout` : "")
    ).trim(),
    initiatorName: (process.env.MPESA_INITIATOR_NAME || "").trim(),
    securityCredential: (process.env.MPESA_SECURITY_CREDENTIAL || "").trim(),
    initiatorPassword: (process.env.MPESA_INITIATOR_PASSWORD || "").trim(),
    certPath: (process.env.MPESA_CERT_PATH || "").trim(),
    defaultTenantId: (process.env.MPESA_DEFAULT_TENANT_ID || "").trim(),
    alertEmail: (process.env.PAYMENT_ALERT_EMAIL || "").trim(),
  };
}

function isC2bConfigured() {
  const cfg = getC2bConfig();
  const missing = [];
  if (!cfg.consumerKey) missing.push("MPESA_CONSUMER_KEY");
  if (!cfg.consumerSecret) missing.push("MPESA_CONSUMER_SECRET");
  if (!cfg.c2bShortCode) missing.push("MPESA_STORE_NUMBER (or MPESA_C2B_SHORTCODE)");
  if (!cfg.validationUrl) missing.push("MPESA_C2B_VALIDATION_URL (or MPESA_CALLBACK_URL)");
  if (!cfg.confirmationUrl) missing.push("MPESA_C2B_CONFIRMATION_URL (or MPESA_CALLBACK_URL)");
  return { configured: missing.length === 0, missing };
}

function isBalanceApiConfigured() {
  const cfg = getC2bConfig();
  const missing = [];
  if (!cfg.consumerKey) missing.push("MPESA_CONSUMER_KEY");
  if (!cfg.consumerSecret) missing.push("MPESA_CONSUMER_SECRET");
  if (!cfg.storeNumber) missing.push("MPESA_STORE_NUMBER");
  if (!cfg.initiatorName) missing.push("MPESA_INITIATOR_NAME");
  if (!cfg.securityCredential && !(cfg.initiatorPassword && cfg.certPath)) {
    missing.push("MPESA_SECURITY_CREDENTIAL (or MPESA_INITIATOR_PASSWORD + MPESA_CERT_PATH)");
  }
  if (!cfg.balanceResultUrl) missing.push("MPESA_BALANCE_RESULT_URL (or MPESA_CALLBACK_URL)");
  if (!cfg.balanceTimeoutUrl) missing.push("MPESA_BALANCE_TIMEOUT_URL (or MPESA_CALLBACK_URL)");
  return { configured: missing.length === 0, missing };
}

function resolveSecurityCredential(cfg) {
  if (cfg.securityCredential) return cfg.securityCredential;
  if (!cfg.initiatorPassword || !cfg.certPath) {
    throw new Error("Missing MPESA_SECURITY_CREDENTIAL or MPESA_INITIATOR_PASSWORD + MPESA_CERT_PATH.");
  }
  const cert = fs.readFileSync(cfg.certPath, "utf8");
  const encrypted = crypto.publicEncrypt(
    { key: cert, padding: crypto.constants.RSA_PKCS1_PADDING },
    Buffer.from(cfg.initiatorPassword, "utf8")
  );
  return encrypted.toString("base64");
}

function parseDarajaTransTime(raw) {
  if (!raw || !/^\d{14}$/.test(String(raw))) return new Date();
  const s = String(raw);
  const year = Number(s.slice(0, 4));
  const month = Number(s.slice(4, 6)) - 1;
  const day = Number(s.slice(6, 8));
  const hour = Number(s.slice(8, 10));
  const min = Number(s.slice(10, 12));
  const sec = Number(s.slice(12, 14));
  // Daraja TransTime is EAT (UTC+3)
  return new Date(Date.UTC(year, month, day, hour - 3, min, sec));
}

/**
 * Parses Daraja AccountBalance pipe-delimited string into structured accounts.
 * Example: "Working Account|KES|5000.00|5000.00|0.00|0.00&Utility Account|KES|1200.50|1200.50|0.00|0.00"
 */
function parseAccountBalanceString(raw) {
  if (!raw || typeof raw !== "string") return [];
  return raw
    .split("&")
    .map((segment) => segment.trim())
    .filter(Boolean)
    .map((segment) => {
      const parts = segment.split("|").map((p) => p.trim());
      if (parts.length < 3) return null;
      const availableBalance = Number(parts[2]);
      const totalBalance = parts.length >= 4 ? Number(parts[3]) : availableBalance;
      return {
        accountName: parts[0],
        currency: parts[1] || "KES",
        availableBalance: Number.isFinite(availableBalance) ? availableBalance : 0,
        totalBalance: Number.isFinite(totalBalance) ? totalBalance : 0,
      };
    })
    .filter(Boolean);
}

/**
 * Registers ValidationURL and ConfirmationURL using Safaricom Daraja C2B v2 API.
 */
async function registerC2bUrls() {
  const cfg = getC2bConfig();
  const status = isC2bConfigured();
  if (!status.configured) {
    const err = new Error(`C2B registration not configured. Missing: ${status.missing.join(", ")}`);
    err.statusCode = 503;
    throw err;
  }

  const accessToken = await getAccessToken();
  const payload = {
    ShortCode: cfg.c2bShortCode,
    ResponseType: cfg.c2bResponseType === "Cancelled" ? "Cancelled" : "Completed",
    ValidationURL: appendPathToken(cfg.validationUrl, cfg.callbackToken),
    ConfirmationURL: appendPathToken(cfg.confirmationUrl, cfg.callbackToken),
  };

  const response = await fetch(`${cfg.baseUrl}/mpesa/c2b/v2/registerurl`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok || (data.ResponseCode !== undefined && String(data.ResponseCode) !== "0")) {
    const err = new Error(
      data.errorMessage || data.ResponseDescription || "Failed to register C2B URLs with Safaricom."
    );
    err.statusCode = 502;
    err.darajaResponse = data;
    throw err;
  }

  return {
    ...data,
    shortCode: cfg.c2bShortCode,
    validationUrl: cfg.validationUrl,
    confirmationUrl: cfg.confirmationUrl,
  };
}

/**
 * Triggers Safaricom Daraja Account Balance v1 API query (result arrives asynchronously at ResultURL).
 */
async function queryAccountBalance({ remarks = "Till Balance Check" } = {}) {
  const cfg = getC2bConfig();
  const status = isBalanceApiConfigured();
  if (!status.configured) {
    const err = new Error(`Account Balance API not configured. Missing: ${status.missing.join(", ")}`);
    err.statusCode = 503;
    throw err;
  }

  const accessToken = await getAccessToken();
  const securityCredential = resolveSecurityCredential(cfg);

  const payload = {
    Initiator: cfg.initiatorName,
    SecurityCredential: securityCredential,
    CommandID: "AccountBalance",
    PartyA: cfg.storeNumber,
    IdentifierType: "4",
    Remarks: String(remarks || "Till Balance Check").slice(0, 100),
    QueueTimeOutURL: appendPathToken(cfg.balanceTimeoutUrl, cfg.callbackToken),
    ResultURL: appendPathToken(cfg.balanceResultUrl, cfg.callbackToken),
  };

  const response = await fetch(`${cfg.baseUrl}/mpesa/accountbalance/v1/query`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok || String(data.ResponseCode) !== "0") {
    const err = new Error(
      data.errorMessage || data.ResponseDescription || "Failed to query Till balance from Safaricom."
    );
    err.statusCode = 502;
    err.darajaResponse = data;
    throw err;
  }

  return {
    conversationId: data.ConversationID,
    originatorConversationId: data.OriginatorConversationID,
    responseDescription: data.ResponseDescription,
    shortCode: cfg.storeNumber,
  };
}

module.exports = {
  getMpesaConfig,
  getC2bConfig,
  isMpesaConfigured,
  isC2bConfigured,
  isBalanceApiConfigured,
  normalizeKenyanPhone,
  formatTimestampEAT,
  buildStkPassword,
  sanitizeAccountReference,
  sanitizeTransactionDesc,
  verifyCallbackToken,
  appendPathToken,
  parseCallbackMetadata,
  parseDarajaTransTime,
  parseAccountBalanceString,
  getAccessToken,
  initiateStkPush,
  queryStkPushStatus,
  registerC2bUrls,
  queryAccountBalance,
};
