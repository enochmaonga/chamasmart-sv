const express = require("express");
const mongoose = require("mongoose");
const User = require("../models/user");
const MpesaTransaction = require("../models/mpesaTransaction");
const { verifyToken, hasPermission } = require("../middleware/authMiddleware");
const { createRateLimiter } = require("../utils/rateLimiter");
const { getMemberDisplayName } = require("../utils/memberName");
const {
  normalizeMonth,
  resolveTenantContributionType,
  applyContribution,
} = require("../utils/recordContribution");
const {
  getMpesaConfig,
  isMpesaConfigured,
  normalizeKenyanPhone,
  verifyCallbackToken,
  parseCallbackMetadata,
  initiateStkPush,
  queryStkPushStatus,
} = require("../utils/mpesaDaraja");

const router = express.Router();

const MIN_AMOUNT_KES = 1;
const MAX_AMOUNT_KES = 250000;

let indexesEnsured = false;

/**
 * Drops legacy sparse unique indexes on checkoutRequestId / mpesaReceiptNumber
 * (which collide on null values) and rebuilds partialFilterExpression indexes.
 */
async function ensureMpesaIndexes() {
  if (indexesEnsured || mongoose.connection.readyState !== 1) return;
  try {
    const indexes = await MpesaTransaction.collection.indexes();
    for (const idx of indexes) {
      if (
        (idx.name === "checkoutRequestId_1" || idx.name === "mpesaReceiptNumber_1") &&
        idx.unique &&
        !idx.partialFilterExpression
      ) {
        await MpesaTransaction.collection.dropIndex(idx.name);
        console.log(`Dropped legacy M-Pesa index: ${idx.name}`);
      }
    }
    await MpesaTransaction.syncIndexes();
    indexesEnsured = true;
  } catch (err) {
    // Don't block requests if collection doesn't exist yet
    if (err.codeName !== "NamespaceNotFound") {
      console.warn("ensureMpesaIndexes warning:", err.message);
    }
  }
}

const stkPushLimiter = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 10,
  message: "Too many M-Pesa payment requests. Please wait a few minutes and try again.",
  keyGenerator: (req) => `${req.user?.id || req.ip}:mpesa-stk`,
});

function mapResultCodeToStatus(resultCode) {
  const code = Number(resultCode);
  if (code === 0) return "completed";
  if (code === 1032) return "cancelled";
  if (code === 1037) return "timeout";
  return "failed";
}

function sanitizeTransaction(tx) {
  if (!tx) return null;
  const { rawCallback: _raw, ...safe } = tx;
  return safe;
}

/**
 * Atomically settles a successful M-Pesa transaction into the Contribution ledger.
 * Safe to invoke from both webhook callback and STK Query reconciliation.
 */
async function settleSuccessfulTransaction(txDoc, {
  resultCode = 0,
  resultDesc = "Payment completed successfully.",
  mpesaReceiptNumber = null,
  transactionDate = null,
  paidAmount = null,
  rawCallback = null,
}) {
  // Verify paid amount matches expected amount if callback reported one
  if (paidAmount !== null && Number.isFinite(paidAmount) && Math.round(paidAmount) !== Math.round(txDoc.amount)) {
    await MpesaTransaction.updateOne(
      { _id: txDoc._id },
      {
        $set: {
          status: "failed",
          resultCode: Number(resultCode),
          resultDesc: `Amount mismatch: expected KES ${txDoc.amount}, received KES ${paidAmount}.`,
          mpesaReceiptNumber: mpesaReceiptNumber || txDoc.mpesaReceiptNumber,
          transactionDate: transactionDate || txDoc.transactionDate,
          postingError: "Paid amount does not match requested contribution amount.",
          ...(rawCallback ? { rawCallback } : {}),
        },
      }
    );
    return MpesaTransaction.findById(txDoc._id).lean();
  }

  // Atomically claim the transaction so concurrent callback + query never double-credit
  const claimed = await MpesaTransaction.findOneAndUpdate(
    { _id: txDoc._id, contributionPosted: false },
    {
      $set: {
        status: "completed",
        resultCode: Number(resultCode),
        resultDesc,
        ...(mpesaReceiptNumber ? { mpesaReceiptNumber } : {}),
        ...(transactionDate ? { transactionDate } : {}),
        contributionPosted: true,
        contributionPostedAt: new Date(),
        postingError: null,
        ...(rawCallback ? { rawCallback } : {}),
      },
    },
    { new: true }
  );

  if (!claimed) {
    // Already posted — still backfill receipt/metadata if callback arrived after STK query
    const backfill = {};
    if (mpesaReceiptNumber && !txDoc.mpesaReceiptNumber) backfill.mpesaReceiptNumber = mpesaReceiptNumber;
    if (transactionDate && !txDoc.transactionDate) backfill.transactionDate = transactionDate;
    if (rawCallback) backfill.rawCallback = rawCallback;
    if (Object.keys(backfill).length > 0) {
      await MpesaTransaction.updateOne({ _id: txDoc._id }, { $set: backfill });
    }
    return MpesaTransaction.findById(txDoc._id).lean();
  }

  try {
    await applyContribution({
      tenantId: claimed.tenantId,
      memberNumber: claimed.memberNumber,
      contributionType: claimed.contributionType,
      amount: claimed.amount,
      month: claimed.month,
      year: claimed.year,
      mode: "add",
    });
  } catch (err) {
    console.error("Failed to post M-Pesa contribution to ledger:", err);
    await MpesaTransaction.updateOne(
      { _id: claimed._id },
      {
        $set: {
          contributionPosted: false,
          contributionPostedAt: null,
          postingError: err.message || "Failed to post contribution.",
        },
      }
    );
  }

  return MpesaTransaction.findById(txDoc._id).lean();
}

// ── GET /api/mpesa/config (authenticated, no secrets) ────────────────────────
router.get("/config", verifyToken, (req, res) => {
  const cfg = getMpesaConfig();
  const status = isMpesaConfigured();

  return res.json({
    enabled: status.configured,
    env: cfg.env,
    transactionType: cfg.transactionType,
    tillNumber: status.configured ? cfg.tillNumber : null,
  });
});

// ── POST /api/mpesa/stk-push (member self-pay OR admin/treasurer on behalf) ──
router.post("/stk-push", verifyToken, stkPushLimiter, async (req, res) => {
  const status = isMpesaConfigured();
  if (!status.configured) {
    return res.status(503).json({
      success: false,
      error: "M-Pesa payments are not configured yet. Contact an administrator.",
      ...(process.env.NODE_ENV !== "production" ? { missing: status.missing } : {}),
    });
  }

  try {
    const canManageOthers =
      req.user.userType === "super" ||
      req.user.userType === "admin" ||
      req.user.userType === "treasurer" ||
      hasPermission(req.user, "contributions:write");

    const requestedTenantId = String(req.body?.tenantId || req.user.tenantId || "").trim();
    if (!requestedTenantId) {
      return res.status(400).json({ success: false, error: "Tenant ID is required." });
    }

    if (req.user.userType !== "super" && req.user.tenantId !== requestedTenantId) {
      return res.status(403).json({
        success: false,
        error: "Access denied. Cannot initiate M-Pesa payment for another tenant.",
      });
    }

    const { phoneNumber, amount, contributionType, month, year, memberNumber: requestedMemberNumber } = req.body || {};

    // Validate amount (Daraja STK Push requires positive integer KES)
    const numericAmount = Number(amount);
    if (!Number.isInteger(numericAmount) || numericAmount < MIN_AMOUNT_KES || numericAmount > MAX_AMOUNT_KES) {
      return res.status(400).json({
        success: false,
        error: `Amount must be a whole number between KES ${MIN_AMOUNT_KES} and KES ${MAX_AMOUNT_KES.toLocaleString("en-US")}.`,
      });
    }

    // Validate month & year
    const normalizedMonth = normalizeMonth(month);
    if (!normalizedMonth) {
      return res.status(400).json({ success: false, error: "Please select a valid month." });
    }

    const parsedYear = Number(year);
    if (!Number.isInteger(parsedYear) || parsedYear < 2000 || parsedYear > 2100) {
      return res.status(400).json({ success: false, error: "Please select a valid 4-digit year." });
    }

    // Resolve target member securely
    let targetMember;
    if (canManageOthers && requestedMemberNumber && String(requestedMemberNumber).trim()) {
      targetMember = await User.findOne({
        tenantId: requestedTenantId,
        memberNumber: String(requestedMemberNumber).trim(),
      })
        .select("_id memberNumber firstName lastName spouseFirstName spouseLastName phoneNumber state")
        .lean();
    } else {
      targetMember = await User.findOne({
        _id: req.user.id,
        tenantId: requestedTenantId,
      })
        .select("_id memberNumber firstName lastName spouseFirstName spouseLastName phoneNumber state")
        .lean();

      if (
        !canManageOthers &&
        requestedMemberNumber &&
        targetMember &&
        String(requestedMemberNumber).trim() !== targetMember.memberNumber
      ) {
        return res.status(403).json({
          success: false,
          error: "Members can only pay for their own contributions.",
        });
      }
    }

    if (!targetMember) {
      return res.status(404).json({ success: false, error: "Member not found in this tenant." });
    }

    const normalizedPhone = normalizeKenyanPhone(phoneNumber || targetMember.phoneNumber);
    if (!normalizedPhone) {
      return res.status(400).json({
        success: false,
        error: "Enter a valid Kenyan M-Pesa phone number (e.g. 0712345678 or 254712345678).",
      });
    }

    const { canonicalType } = await resolveTenantContributionType(requestedTenantId, contributionType);
    const cfg = getMpesaConfig();

    await ensureMpesaIndexes();

    const tx = await MpesaTransaction.create({
      tenantId: requestedTenantId,
      memberId: targetMember._id,
      memberNumber: targetMember.memberNumber,
      memberName: getMemberDisplayName(targetMember),
      initiatedBy: req.user.id,
      initiatedByRole: req.user.userType || "user",
      contributionType: canonicalType,
      month: normalizedMonth,
      year: parsedYear,
      amount: numericAmount,
      phoneNumber: normalizedPhone,
      transactionType: cfg.transactionType,
      businessShortCode: cfg.storeNumber,
      partyB: cfg.tillNumber,
      accountReference: targetMember.memberNumber,
      transactionDesc: `${normalizedMonth.slice(0, 3)} ${parsedYear}`,
      status: "initiating",
    });

    try {
      const stk = await initiateStkPush({
        phoneNumber: normalizedPhone,
        amount: numericAmount,
        accountReference: targetMember.memberNumber,
        transactionDesc: `${normalizedMonth.slice(0, 3)} ${parsedYear}`,
      });

      tx.merchantRequestId = stk.merchantRequestId;
      tx.checkoutRequestId = stk.checkoutRequestId;
      tx.accountReference = stk.payloadSummary.accountReference;
      tx.transactionDesc = stk.payloadSummary.transactionDesc;
      tx.status = "pending";
      tx.resultDesc = stk.customerMessage || "STK Push prompt sent to phone.";
      await tx.save();

      return res.status(201).json({
        success: true,
        transactionId: tx._id,
        checkoutRequestId: tx.checkoutRequestId,
        merchantRequestId: tx.merchantRequestId,
        customerMessage: stk.customerMessage || "Check your phone and enter your M-Pesa PIN to complete payment.",
        status: tx.status,
        tillNumber: cfg.tillNumber,
      });
    } catch (darajaError) {
      tx.status = "failed";
      tx.resultDesc = darajaError.message || "Failed to send M-Pesa prompt.";
      await tx.save();

      return res.status(darajaError.statusCode || 502).json({
        success: false,
        error: darajaError.message || "Failed to send M-Pesa prompt. Please try again.",
        transactionId: tx._id,
      });
    }
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ success: false, error: err.message });
    }
    console.error("M-Pesa STK Push error:", err);
    return res.status(500).json({
      success: false,
      error: "Unable to initiate M-Pesa payment right now.",
      ...(err.code === 11000 ? { reason: "duplicate_index_key" } : {}),
    });
  }
});

// ── POST /api/mpesa/callback (Safaricom Daraja Webhook) ──────────────────────
router.post("/callback", async (req, res) => {
  if (!verifyCallbackToken(req.query?.token)) {
    console.warn("Rejected M-Pesa callback with invalid token.");
    return res.status(401).json({ ResultCode: 1, ResultDesc: "Unauthorized" });
  }

  try {
    const stkCallback = req.body?.Body?.stkCallback;
    if (!stkCallback || !stkCallback.CheckoutRequestID) {
      return res.status(200).json({ ResultCode: 0, ResultDesc: "Accepted" });
    }

    const checkoutRequestId = String(stkCallback.CheckoutRequestID);
    const resultCode = Number(stkCallback.ResultCode);
    const resultDesc = String(stkCallback.ResultDesc || "");

    const tx = await MpesaTransaction.findOne({ checkoutRequestId });
    if (!tx) {
      console.warn("M-Pesa callback received for unknown CheckoutRequestID:", checkoutRequestId);
      return res.status(200).json({ ResultCode: 0, ResultDesc: "Accepted" });
    }

    if (resultCode === 0) {
      const metadata = parseCallbackMetadata(stkCallback.CallbackMetadata?.Item);
      await settleSuccessfulTransaction(tx, {
        resultCode,
        resultDesc: resultDesc || "The service request is processed successfully.",
        mpesaReceiptNumber: metadata.mpesaReceiptNumber,
        transactionDate: metadata.transactionDate,
        paidAmount: metadata.amount,
        rawCallback: req.body,
      });
    } else {
      const nextStatus = mapResultCodeToStatus(resultCode);
      await MpesaTransaction.updateOne(
        { _id: tx._id, contributionPosted: false },
        {
          $set: {
            status: nextStatus,
            resultCode,
            resultDesc,
            rawCallback: req.body,
          },
        }
      );
    }

    return res.status(200).json({ ResultCode: 0, ResultDesc: "Accepted" });
  } catch (err) {
    console.error("M-Pesa callback processing error:", err);
    // Still acknowledge to prevent runaway Safaricom retries after logging
    return res.status(200).json({ ResultCode: 0, ResultDesc: "Accepted" });
  }
});

// ── GET /api/mpesa/status/:transactionId (poll + optional STK Query) ─────────
router.get("/status/:transactionId", verifyToken, async (req, res) => {
  const { transactionId } = req.params;
  if (!mongoose.Types.ObjectId.isValid(transactionId)) {
    return res.status(400).json({ error: "Invalid transaction ID." });
  }

  try {
    let tx = await MpesaTransaction.findById(transactionId).lean();
    if (!tx) {
      return res.status(404).json({ error: "Transaction not found." });
    }

    // Tenant isolation
    if (req.user.userType !== "super" && tx.tenantId !== req.user.tenantId) {
      return res.status(403).json({ error: "Access denied." });
    }

    // Members can only view their own transactions
    const canViewAll =
      req.user.userType === "super" ||
      req.user.userType === "admin" ||
      req.user.userType === "treasurer" ||
      hasPermission(req.user, "contributions:read");

    if (!canViewAll && String(tx.memberId) !== String(req.user.id)) {
      return res.status(403).json({ error: "Access denied." });
    }

    // Active reconciliation via STK Query if requested and still pending
    const shouldRefresh = req.query.refresh === "true" || req.query.refresh === "1";
    if (shouldRefresh && tx.status === "pending" && tx.checkoutRequestId && isMpesaConfigured().configured) {
      try {
        const queryResp = await queryStkPushStatus(tx.checkoutRequestId);
        const resultCodeRaw = queryResp.data?.ResultCode;
        if (resultCodeRaw !== undefined && resultCodeRaw !== null && resultCodeRaw !== "") {
          const resultCode = Number(resultCodeRaw);
          const resultDesc = String(queryResp.data?.ResultDesc || "");
          if (resultCode === 0) {
            tx = await settleSuccessfulTransaction(tx, {
              resultCode: 0,
              resultDesc: resultDesc || "Confirmed via M-Pesa status query.",
            });
          } else {
            const nextStatus = mapResultCodeToStatus(resultCode);
            await MpesaTransaction.updateOne(
              { _id: tx._id, contributionPosted: false },
              {
                $set: {
                  status: nextStatus,
                  resultCode,
                  resultDesc,
                },
              }
            );
            tx = await MpesaTransaction.findById(tx._id).lean();
          }
        }
      } catch (queryErr) {
        // Querying too quickly often returns temporary Daraja error; keep current pending status
        console.warn("STK status query note:", queryErr.message);
      }
    }

    return res.json({ transaction: sanitizeTransaction(tx) });
  } catch (err) {
    console.error("M-Pesa status error:", err);
    return res.status(500).json({ error: "Unable to check transaction status." });
  }
});

// ── GET /api/mpesa/transactions (tenant or member history) ───────────────────
router.get("/transactions", verifyToken, async (req, res) => {
  try {
    const tenantId = String(req.query.tenantId || req.user.tenantId || "").trim();
    if (!tenantId) {
      return res.status(400).json({ error: "Tenant ID is required." });
    }

    if (req.user.userType !== "super" && req.user.tenantId !== tenantId) {
      return res.status(403).json({ error: "Access denied." });
    }

    const canViewAll =
      req.user.userType === "super" ||
      req.user.userType === "admin" ||
      req.user.userType === "treasurer" ||
      hasPermission(req.user, "contributions:read");

    const filter = { tenantId };
    if (!canViewAll) {
      filter.memberId = req.user.id;
    } else if (req.query.memberNumber && String(req.query.memberNumber).trim()) {
      filter.memberNumber = String(req.query.memberNumber).trim();
    }

    const allowedStatuses = ["initiating", "pending", "completed", "failed", "cancelled", "timeout"];
    if (req.query.status && allowedStatuses.includes(String(req.query.status).toLowerCase())) {
      filter.status = String(req.query.status).toLowerCase();
    }

    const transactions = await MpesaTransaction.find(filter)
      .select("-rawCallback")
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();

    return res.json({ transactions });
  } catch (err) {
    console.error("M-Pesa transactions list error:", err);
    return res.status(500).json({ error: "Unable to load M-Pesa transactions." });
  }
});

module.exports = router;
