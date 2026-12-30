const crypto = require("crypto");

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

module.exports = {
  getMpesaConfig,
  isMpesaConfigured,
  normalizeKenyanPhone,
  formatTimestampEAT,
  buildStkPassword,
  sanitizeAccountReference,
  sanitizeTransactionDesc,
  verifyCallbackToken,
  parseCallbackMetadata,
  getAccessToken,
  initiateStkPush,
  queryStkPushStatus,
};
