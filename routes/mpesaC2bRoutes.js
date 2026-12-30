const express = require("express");
const mongoose = require("mongoose");
const User = require("../models/user");
const Tenant = require("../models/tenantModel");
const MpesaC2bPayment = require("../models/mpesaC2bPayment");
const MpesaBalanceSnapshot = require("../models/mpesaBalanceSnapshot");
const sendEmail = require("../utils/sendEmail");
const { verifyToken, hasPermission } = require("../middleware/authMiddleware");
const { createRateLimiter } = require("../utils/rateLimiter");
const { getMemberDisplayName } = require("../utils/memberName");
const {
  normalizeMonth,
  resolveTenantContributionType,
  applyContribution,
} = require("../utils/recordContribution");
const {
  getC2bConfig,
  isC2bConfigured,
  isBalanceApiConfigured,
  verifyCallbackToken,
  parseDarajaTransTime,
  parseAccountBalanceString,
  registerC2bUrls,
  queryAccountBalance,
} = require("../utils/mpesaDaraja");

const webhookRouter = express.Router();
const apiRouter = express.Router();

const balanceRefreshLimiter = createRateLimiter({
  windowMs: 5 * 60 * 1000,
  max: 5,
  message: "Please wait a moment before requesting another live balance check.",
  keyGenerator: (req) => `${req.user?.id || req.ip}:balance-refresh`,
});

function canAccessFinancialC2b(user) {
  if (!user) return false;
  return (
    user.userType === "super" ||
    user.userType === "admin" ||
    user.userType === "treasurer" ||
    hasPermission(user, "contributions:read") ||
    hasPermission(user, "contributions:write")
  );
}

async function resolveDefaultTenantId() {
  const cfg = getC2bConfig();
  if (cfg.defaultTenantId) return cfg.defaultTenantId;

  const activeTenants = await Tenant.find({ status: { $ne: "inactive" } })
    .select("tenantId")
    .limit(2)
    .lean();

  if (activeTenants.length === 1) {
    return activeTenants[0].tenantId;
  }

  return null;
}

async function sendOptionalPaymentAlert(payment) {
  const cfg = getC2bConfig();
  if (!cfg.alertEmail || !sendEmail.isEmailConfigured()) return;

  try {
    const subject = `Till Payment Received: KES ${Number(payment.amount).toLocaleString("en-US")} (${payment.transId})`;
    const text = [
      "A new Buy Goods Till payment was received.",
      "",
      `Amount: KES ${payment.amount}`,
      `Receipt: ${payment.transId}`,
      `Payer: ${payment.payerName || "Unknown"}`,
      `Reference: ${payment.billRefNumber || "—"}`,
      `Till Balance After: ${payment.orgAccountBalance || "—"}`,
      `Time: ${new Date(payment.paidAt).toLocaleString("en-KE", { timeZone: "Africa/Nairobi" })}`,
      "",
      "Log in to ChamaSmart -> Contributions -> C2B Till & Balance to post it to a member.",
    ].join("\n");

    await sendEmail(cfg.alertEmail, subject, text);
  } catch (err) {
    console.warn("Optional payment alert email failed:", err.message);
  }
}

// ══════════════════════════════════════════════════════════════════════════════
// PUBLIC SAFARICOM DARAJA WEBHOOKS (mounted at /api/payments)
// Neutral URL paths avoid Daraja-restricted keywords (mpesa, safaricom, etc.)
// ══════════════════════════════════════════════════════════════════════════════

// POST /api/payments/c2b/validate (also accepts path token to avoid Daraja stripping query strings)
webhookRouter.post(["/c2b/validate", "/c2b/validate/:token"], (req, res) => {
  const token = req.params?.token || req.query?.token;
  if (!verifyCallbackToken(token)) {
    console.warn("Rejected C2B validation with invalid token. Has token:", Boolean(token));
    return res.status(401).json({ ResultCode: "C2B00016", ResultDesc: "Unauthorized" });
  }

  console.log("C2B validate hit:", {
    transId: req.body?.TransID,
    amount: req.body?.TransAmount,
    shortCode: req.body?.BusinessShortCode,
    billRef: req.body?.BillRefNumber,
  });

  // Accept incoming Buy Goods Till payments
  return res.status(200).json({ ResultCode: 0, ResultDesc: "Accepted" });
});

// POST /api/payments/c2b/confirm (also accepts path token to avoid Daraja stripping query strings)
webhookRouter.post(["/c2b/confirm", "/c2b/confirm/:token"], async (req, res) => {
  const token = req.params?.token || req.query?.token;
  if (!verifyCallbackToken(token)) {
    console.warn("Rejected C2B confirmation with invalid token. Has token:", Boolean(token));
    return res.status(401).json({ ResultCode: "C2B00016", ResultDesc: "Unauthorized" });
  }

  try {
    const body = req.body || {};
    const transId = String(body.TransID || "").trim();
    const amount = Number(body.TransAmount);

    console.log("C2B confirm hit:", {
      transId,
      amount,
      shortCode: body.BusinessShortCode,
      billRef: body.BillRefNumber,
      orgBalance: body.OrgAccountBalance,
    });

    if (!transId || !Number.isFinite(amount) || amount <= 0) {
      console.warn("C2B confirm ignored (missing TransID or invalid amount):", { transId, amount });
      return res.status(200).json({ ResultCode: 0, ResultDesc: "Accepted" });
    }

    // Deduplicate retries from Safaricom
    const existing = await MpesaC2bPayment.findOne({ transId }).select("_id").lean();
    if (existing) {
      return res.status(200).json({ ResultCode: 0, ResultDesc: "Accepted" });
    }

    const firstName = String(body.FirstName || "").trim();
    const middleName = String(body.MiddleName || "").trim();
    const lastName = String(body.LastName || "").trim();
    const payerName = [firstName, middleName, lastName].filter(Boolean).join(" ").trim();
    const orgAccountBalance = body.OrgAccountBalance !== undefined ? String(body.OrgAccountBalance).trim() : "";
    const paidAt = parseDarajaTransTime(body.TransTime);
    const tenantId = await resolveDefaultTenantId();

    const payment = await MpesaC2bPayment.create({
      tenantId,
      transId,
      transType: String(body.TransactionType || "Buy Goods").trim(),
      transTime: body.TransTime ? String(body.TransTime) : null,
      paidAt,
      amount,
      businessShortCode: String(body.BusinessShortCode || "").trim(),
      billRefNumber: String(body.BillRefNumber || "").trim(),
      invoiceNumber: String(body.InvoiceNumber || "").trim(),
      orgAccountBalance,
      msisdn: String(body.MSISDN || "").trim(),
      firstName,
      middleName,
      lastName,
      payerName,
      status: "unmatched",
      isRead: false,
      rawPayload: body,
    });

    // Automatically record the latest Till balance snapshot reported by Safaricom
    const parsedOrgBalance = Number(orgAccountBalance);
    if (orgAccountBalance && Number.isFinite(parsedOrgBalance)) {
      await MpesaBalanceSnapshot.create({
        source: "c2b_confirmation",
        shortCode: String(body.BusinessShortCode || "").trim(),
        status: "completed",
        balances: [
          {
            accountName: "Till Account",
            currency: "KES",
            availableBalance: parsedOrgBalance,
            totalBalance: parsedOrgBalance,
          },
        ],
        rawBalanceText: orgAccountBalance,
        resultCode: 0,
        resultDesc: `Captured from C2B payment ${transId}`,
        recordedAt: paidAt,
      });
    }

    // Fire optional email alert without blocking webhook ACK
    sendOptionalPaymentAlert(payment);

    return res.status(200).json({ ResultCode: 0, ResultDesc: "Accepted" });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(200).json({ ResultCode: 0, ResultDesc: "Accepted" });
    }
    console.error("C2B confirmation webhook error:", err);
    return res.status(200).json({ ResultCode: 0, ResultDesc: "Accepted" });
  }
});

// POST /api/payments/balance/result
webhookRouter.post(["/balance/result", "/balance/result/:token"], async (req, res) => {
  const token = req.params?.token || req.query?.token;
  if (!verifyCallbackToken(token)) {
    console.warn("Rejected balance result callback with invalid token. Has token:", Boolean(token));
    return res.status(401).json({ ResultCode: 1, ResultDesc: "Unauthorized" });
  }

  try {
    const result = req.body?.Result || {};
    const conversationId = String(result.ConversationID || "").trim();
    const originatorConversationId = String(result.OriginatorConversationID || "").trim();
    const resultCode = Number(result.ResultCode);
    const resultDesc = String(result.ResultDesc || "");

    const params = Array.isArray(result.ResultParameters?.ResultParameter)
      ? result.ResultParameters.ResultParameter
      : [];
    const balanceParam = params.find((p) => p?.Key === "AccountBalance");
    const rawBalanceText = balanceParam?.Value ? String(balanceParam.Value) : "";
    const parsedBalances = parseAccountBalanceString(rawBalanceText);

    const update = {
      status: resultCode === 0 ? "completed" : "failed",
      resultCode: Number.isFinite(resultCode) ? resultCode : null,
      resultDesc,
      rawBalanceText,
      balances: parsedBalances,
      recordedAt: new Date(),
    };

    const updated = conversationId
      ? await MpesaBalanceSnapshot.findOneAndUpdate(
          { conversationId },
          { $set: update },
          { new: true }
        )
      : null;

    if (!updated) {
      await MpesaBalanceSnapshot.create({
        source: "account_balance_api",
        shortCode: getC2bConfig().storeNumber || "",
        conversationId: conversationId || null,
        originatorConversationId: originatorConversationId || null,
        ...update,
      });
    }

    return res.status(200).json({ ResultCode: 0, ResultDesc: "Accepted" });
  } catch (err) {
    console.error("Balance result callback error:", err);
    return res.status(200).json({ ResultCode: 0, ResultDesc: "Accepted" });
  }
});

// POST /api/payments/balance/timeout
webhookRouter.post(["/balance/timeout", "/balance/timeout/:token"], async (req, res) => {
  const token = req.params?.token || req.query?.token;
  if (!verifyCallbackToken(token)) {
    return res.status(401).json({ ResultCode: 1, ResultDesc: "Unauthorized" });
  }

  try {
    const conversationId = String(req.body?.Result?.ConversationID || "").trim();
    if (conversationId) {
      await MpesaBalanceSnapshot.updateOne(
        { conversationId, status: "pending" },
        { $set: { status: "timeout", resultDesc: "Safaricom balance query timed out." } }
      );
    }
    return res.status(200).json({ ResultCode: 0, ResultDesc: "Accepted" });
  } catch (err) {
    console.error("Balance timeout callback error:", err);
    return res.status(200).json({ ResultCode: 0, ResultDesc: "Accepted" });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// AUTHENTICATED C2B & TILL BALANCE API (mounted at /api/mpesa)
// ══════════════════════════════════════════════════════════════════════════════

// GET /api/mpesa/c2b/status
apiRouter.get("/c2b/status", verifyToken, async (req, res) => {
  if (!canAccessFinancialC2b(req.user)) {
    return res.status(403).json({ error: "Only admins and treasurers can view Till C2B settings." });
  }

  try {
    const cfg = getC2bConfig();
    const c2bCheck = isC2bConfigured();
    const balanceCheck = isBalanceApiConfigured();

    const scopeFilter = {};
    if (req.user.userType !== "super") {
      scopeFilter.$or = [{ tenantId: req.user.tenantId }, { tenantId: null }];
    }

    const [unreadCount, unmatchedCount, latestBalance] = await Promise.all([
      MpesaC2bPayment.countDocuments({ ...scopeFilter, isRead: false }),
      MpesaC2bPayment.countDocuments({ ...scopeFilter, status: "unmatched" }),
      MpesaBalanceSnapshot.findOne({ status: "completed" }).sort({ recordedAt: -1 }).lean(),
    ]);

    return res.json({
      c2bConfigured: c2bCheck.configured,
      c2bMissing: process.env.NODE_ENV !== "production" ? c2bCheck.missing : undefined,
      balanceApiConfigured: balanceCheck.configured,
      balanceApiMissing: process.env.NODE_ENV !== "production" ? balanceCheck.missing : undefined,
      shortCode: c2bCheck.configured ? cfg.c2bShortCode : null,
      tillNumber: cfg.tillNumber || null,
      validationUrl: cfg.validationUrl || null,
      confirmationUrl: cfg.confirmationUrl || null,
      unreadCount,
      unmatchedCount,
      latestBalance,
    });
  } catch (err) {
    console.error("C2B status error:", err);
    return res.status(500).json({ error: "Unable to load C2B status." });
  }
});

// POST /api/mpesa/c2b/register-urls (admin/super only)
apiRouter.post("/c2b/register-urls", verifyToken, async (req, res) => {
  if (!["admin", "super"].includes(req.user?.userType)) {
    return res.status(403).json({ error: "Only administrators can register C2B URLs." });
  }

  try {
    const result = await registerC2bUrls();
    console.log("C2B URLs registered:", {
      shortCode: result.shortCode,
      validationUrl: result.validationUrl,
      confirmationUrl: result.confirmationUrl,
      responseDescription: result.ResponseDescription || result.responseDescription,
    });
    return res.json({
      success: true,
      message: "C2B validation and confirmation URLs registered with Safaricom.",
      shortCode: result.shortCode,
      validationUrl: result.validationUrl,
      confirmationUrl: result.confirmationUrl,
      responseDescription: result.ResponseDescription || result.responseDescription || "Success",
    });
  } catch (err) {
    console.error("Register C2B URLs error:", err);
    return res.status(err.statusCode || 502).json({
      success: false,
      error: err.message || "Failed to register C2B URLs.",
    });
  }
});

// GET /api/mpesa/c2b/payments
apiRouter.get("/c2b/payments", verifyToken, async (req, res) => {
  if (!canAccessFinancialC2b(req.user)) {
    return res.status(403).json({ error: "Only admins and treasurers can view Till C2B payments." });
  }

  try {
    const baseScope = {};
    if (req.user.userType !== "super") {
      baseScope.$or = [{ tenantId: req.user.tenantId }, { tenantId: null }];
    } else if (req.query.tenantId && String(req.query.tenantId).trim()) {
      baseScope.$or = [{ tenantId: String(req.query.tenantId).trim() }, { tenantId: null }];
    }

    const filter = { ...baseScope };
    const statusParam = String(req.query.status || "all").toLowerCase();
    if (["unmatched", "matched", "ignored"].includes(statusParam)) {
      filter.status = statusParam;
    }

    const [payments, unreadCount, unmatchedCount] = await Promise.all([
      MpesaC2bPayment.find(filter)
        .select("-rawPayload")
        .sort({ paidAt: -1, createdAt: -1 })
        .limit(100)
        .lean(),
      MpesaC2bPayment.countDocuments({ ...baseScope, isRead: false }),
      MpesaC2bPayment.countDocuments({ ...baseScope, status: "unmatched" }),
    ]);

    return res.json({
      payments,
      unreadCount,
      unmatchedCount,
    });
  } catch (err) {
    console.error("Fetch C2B payments error:", err);
    return res.status(500).json({ error: "Unable to load C2B payments." });
  }
});

// POST /api/mpesa/c2b/payments/mark-read
apiRouter.post("/c2b/payments/mark-read", verifyToken, async (req, res) => {
  if (!canAccessFinancialC2b(req.user)) {
    return res.status(403).json({ error: "Access denied." });
  }

  try {
    const scope = { isRead: false };
    if (req.user.userType !== "super") {
      scope.$or = [{ tenantId: req.user.tenantId }, { tenantId: null }];
    }
    await MpesaC2bPayment.updateMany(scope, { $set: { isRead: true } });
    return res.json({ success: true });
  } catch (err) {
    console.error("Mark C2B read error:", err);
    return res.status(500).json({ error: "Unable to mark notifications as read." });
  }
});

// POST /api/mpesa/c2b/payments/:id/match
apiRouter.post("/c2b/payments/:id/match", verifyToken, async (req, res) => {
  if (!hasPermission(req.user, "contributions:write")) {
    return res.status(403).json({ error: "Only admins and treasurers can post C2B payments." });
  }

  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ error: "Invalid payment ID." });
  }

  try {
    const tenantId = String(req.body?.tenantId || req.user.tenantId || "").trim();
    const memberNumber = String(req.body?.memberNumber || "").trim();
    const contributionType = req.body?.contributionType;
    const normalizedMonth = normalizeMonth(req.body?.month);
    const parsedYear = Number(req.body?.year);

    if (!tenantId || !memberNumber || !normalizedMonth || !Number.isInteger(parsedYear)) {
      return res.status(400).json({
        error: "Tenant, member, contribution type, month, and year are required.",
      });
    }

    if (req.user.userType !== "super" && req.user.tenantId !== tenantId) {
      return res.status(403).json({ error: "Access denied for this tenant." });
    }

    const { canonicalType } = await resolveTenantContributionType(tenantId, contributionType);

    const member = await User.findOne({ tenantId, memberNumber })
      .select("_id memberNumber firstName lastName spouseFirstName spouseLastName")
      .lean();
    if (!member) {
      return res.status(404).json({ error: "Member not found in this tenant." });
    }

    const existing = await MpesaC2bPayment.findById(id).lean();
    if (!existing) {
      return res.status(404).json({ error: "C2B payment not found." });
    }
    if (existing.tenantId && req.user.userType !== "super" && existing.tenantId !== req.user.tenantId) {
      return res.status(403).json({ error: "Access denied." });
    }

    // Atomically claim the unmatched payment to prevent double posting
    const claimed = await MpesaC2bPayment.findOneAndUpdate(
      { _id: id, status: "unmatched", contributionPosted: false },
      {
        $set: {
          tenantId,
          status: "matched",
          isRead: true,
          matchedMemberId: member._id,
          matchedMemberNumber: member.memberNumber,
          matchedMemberName: getMemberDisplayName(member),
          matchedContributionType: canonicalType,
          matchedMonth: normalizedMonth,
          matchedYear: parsedYear,
          matchedBy: req.user.id,
          matchedAt: new Date(),
          contributionPosted: true,
          postingError: null,
        },
      },
      { new: true }
    );

    if (!claimed) {
      return res.status(409).json({ error: "This C2B payment has already been matched or ignored." });
    }

    try {
      await applyContribution({
        tenantId,
        memberNumber: member.memberNumber,
        contributionType: canonicalType,
        amount: claimed.amount,
        month: normalizedMonth,
        year: parsedYear,
        mode: "add",
      });
    } catch (postErr) {
      await MpesaC2bPayment.updateOne(
        { _id: claimed._id },
        {
          $set: {
            status: "unmatched",
            contributionPosted: false,
            postingError: postErr.message || "Failed to post contribution.",
          },
        }
      );
      throw postErr;
    }

    const safePayment = await MpesaC2bPayment.findById(claimed._id).select("-rawPayload").lean();
    return res.json({
      success: true,
      message: `Posted KES ${claimed.amount} (${claimed.transId}) to ${getMemberDisplayName(member)}.`,
      payment: safePayment,
    });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error("Match C2B payment error:", err);
    return res.status(500).json({ error: "Unable to post C2B payment." });
  }
});

// POST /api/mpesa/c2b/payments/:id/ignore
apiRouter.post("/c2b/payments/:id/ignore", verifyToken, async (req, res) => {
  if (!hasPermission(req.user, "contributions:write")) {
    return res.status(403).json({ error: "Only admins and treasurers can update C2B payments." });
  }

  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ error: "Invalid payment ID." });
  }

  try {
    const scope = { _id: id, status: "unmatched" };
    if (req.user.userType !== "super") {
      scope.$or = [{ tenantId: req.user.tenantId }, { tenantId: null }];
    }

    const updated = await MpesaC2bPayment.findOneAndUpdate(
      scope,
      { $set: { status: "ignored", isRead: true, matchedBy: req.user.id, matchedAt: new Date() } },
      { new: true }
    )
      .select("-rawPayload")
      .lean();

    if (!updated) {
      return res.status(404).json({ error: "Unmatched C2B payment not found." });
    }

    return res.json({ success: true, payment: updated });
  } catch (err) {
    console.error("Ignore C2B payment error:", err);
    return res.status(500).json({ error: "Unable to ignore payment." });
  }
});

// GET /api/mpesa/balance
apiRouter.get("/balance", verifyToken, async (req, res) => {
  if (!canAccessFinancialC2b(req.user)) {
    return res.status(403).json({ error: "Only admins and treasurers can view Till balance." });
  }

  try {
    const [latestCompleted, latestPending, history] = await Promise.all([
      MpesaBalanceSnapshot.findOne({ status: "completed" }).sort({ recordedAt: -1 }).lean(),
      MpesaBalanceSnapshot.findOne({
        source: "account_balance_api",
        status: "pending",
      })
        .sort({ createdAt: -1 })
        .lean(),
      MpesaBalanceSnapshot.find({ status: "completed" })
        .sort({ recordedAt: -1 })
        .limit(10)
        .lean(),
    ]);

    return res.json({
      latestBalance: latestCompleted,
      pendingQuery: latestPending,
      history,
      balanceApiConfigured: isBalanceApiConfigured().configured,
    });
  } catch (err) {
    console.error("Fetch Till balance error:", err);
    return res.status(500).json({ error: "Unable to load Till balance." });
  }
});

// POST /api/mpesa/balance/refresh
apiRouter.post("/balance/refresh", verifyToken, balanceRefreshLimiter, async (req, res) => {
  if (!hasPermission(req.user, "contributions:write")) {
    return res.status(403).json({ error: "Only admins and treasurers can query the live Till balance." });
  }

  const check = isBalanceApiConfigured();
  if (!check.configured) {
    return res.status(503).json({
      success: false,
      error: "Live Account Balance API is not configured yet. Configure MPESA_INITIATOR_NAME and MPESA_SECURITY_CREDENTIAL (or MPESA_INITIATOR_PASSWORD + MPESA_CERT_PATH).",
      ...(process.env.NODE_ENV !== "production" ? { missing: check.missing } : {}),
    });
  }

  try {
    const result = await queryAccountBalance({ remarks: "ChamaSmart Till Balance" });
    const snapshot = await MpesaBalanceSnapshot.create({
      source: "account_balance_api",
      shortCode: result.shortCode,
      status: "pending",
      conversationId: result.conversationId,
      originatorConversationId: result.originatorConversationId,
      requestedBy: req.user.id,
      resultDesc: result.responseDescription || "Balance query submitted to Safaricom.",
      recordedAt: new Date(),
    });

    return res.status(202).json({
      success: true,
      message: "Balance query sent to Safaricom. Waiting for callback...",
      snapshotId: snapshot._id,
      conversationId: result.conversationId,
    });
  } catch (err) {
    console.error("Refresh Till balance error:", err);
    return res.status(err.statusCode || 502).json({
      success: false,
      error: err.message || "Failed to query live Till balance.",
    });
  }
});

module.exports = { webhookRouter, apiRouter };
