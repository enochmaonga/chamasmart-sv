const express = require('express');
const mongoose = require('mongoose');
const User = require('../models/user');
const PasswordResetRequest = require('../models/passwordResetRequest');
const sendEmail = require('../utils/sendEmail');
const { verifyToken } = require('../middleware/authMiddleware');
const { createRateLimiter } = require('../utils/rateLimiter');
const { getPasswordPolicyError } = require('../utils/passwordPolicy');
const { hashPassword, comparePassword } = require('../utils/passwordHash');
const { generateTemporaryPassword } = require('../utils/temporaryPassword');
const { getMemberDisplayName } = require('../utils/memberName');
const { createUniqueUsername } = require('../utils/username');
const {
  normalizeRecoveryCode,
  hashRecoveryCode,
  generateRecoveryCodeSet,
  hashesEqualHex,
} = require('../utils/recoveryCodes');
const {
  hashIp,
  buildClientUrl,
  generateResetToken,
  findMatchingUsers,
} = require('../utils/passwordReset');

const router = express.Router();

const PENDING_REQUEST_TTL_MS = 48 * 60 * 60 * 1000; // 48 hours
const APPROVED_RESET_LINK_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const APPROVED_TEMP_PASSWORD_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const RECOVERY_RESET_TOKEN_TTL_MS = 15 * 60 * 1000; // 15 minutes
const RECOVERY_MAX_ATTEMPTS = 5;
const RECOVERY_LOCKOUT_MS = 15 * 60 * 1000;
const REQUEST_COOLDOWN_MS = 10 * 60 * 1000; // 10 min dedupe window

const GENERIC_REQUEST_MESSAGE =
  'If an active account matches those details, a password reset request has been submitted for administrator approval. Please contact your chama administrator to verify your identity.';
const GENERIC_RECOVERY_ERROR = 'Invalid account details or recovery code.';

const resetRequestLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: 'Too many reset requests from this device. Please try again in 15 minutes.',
});

const recoveryVerifyLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: 'Too many recovery code attempts. Please try again in 15 minutes.',
});

const securityActionLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: 'Too many security attempts. Please wait a few minutes and try again.',
});

function buildReviewerScope(reqUser, requestedTenantId) {
  if (!reqUser || !['admin', 'super'].includes(reqUser.userType)) {
    return null;
  }

  if (reqUser.userType === 'super') {
    const scope = {
      userId: { $ne: reqUser.id },
      userType: { $in: ['admin', 'treasurer', 'secretary', 'user'] },
    };
    if (requestedTenantId && String(requestedTenantId).trim()) {
      scope.tenantId = String(requestedTenantId).trim();
    }
    return scope;
  }

  // Tenant admins strictly manage non-admin members within their own tenant and never themselves
  if (requestedTenantId && String(requestedTenantId).trim() !== reqUser.tenantId) {
    return 'FORBIDDEN_TENANT';
  }
  return {
    tenantId: reqUser.tenantId,
    userId: { $ne: reqUser.id },
    userType: { $in: ['user', 'secretary', 'treasurer'] },
  };
}

function canReviewRequest(reqUser, resetRequest) {
  if (!reqUser || !resetRequest) return false;
  if (String(resetRequest.userId) === String(reqUser.id)) return false;

  if (reqUser.userType === 'super') {
    return ['admin', 'treasurer', 'secretary', 'user'].includes(resetRequest.userType);
  }

  if (reqUser.userType === 'admin') {
    return (
      resetRequest.tenantId === reqUser.tenantId &&
      ['user', 'secretary', 'treasurer'].includes(resetRequest.userType)
    );
  }

  return false;
}

async function expireStalePendingRequests(filter = {}) {
  await PasswordResetRequest.updateMany(
    {
      ...filter,
      status: 'pending',
      expiresAt: { $lte: new Date() },
    },
    { $set: { status: 'expired' } }
  );
}

async function recordRecoveryCodeFailure(userId) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const current = await User.findById(userId)
      .select('+recoveryCodeFailedAttempts +recoveryCodeLockedUntil')
      .lean();
    if (!current) return false;

    const now = new Date();
    const lockExpired = current.recoveryCodeLockedUntil && current.recoveryCodeLockedUntil <= now;
    const storedAttempts = current.recoveryCodeFailedAttempts || 0;
    const nextAttempts = (lockExpired ? 0 : storedAttempts) + 1;
    const lockedUntil = nextAttempts >= RECOVERY_MAX_ATTEMPTS
      ? new Date(now.getTime() + RECOVERY_LOCKOUT_MS)
      : null;

    const result = await User.updateOne(
      {
        _id: userId,
        recoveryCodeFailedAttempts: storedAttempts === 0 ? { $in: [0, null] } : storedAttempts,
        recoveryCodeLockedUntil: current.recoveryCodeLockedUntil || null,
      },
      {
        $set: {
          recoveryCodeFailedAttempts: nextAttempts,
          recoveryCodeLockedUntil: lockedUntil,
        },
      }
    );

    if (result.modifiedCount) return Boolean(lockedUntil);
  }

  return false;
}

async function getReviewerDisplayName(userId, fallbackEmail) {
  const reviewer = await User.findById(userId)
    .select('firstName lastName spouseFirstName spouseLastName email')
    .lean();
  if (!reviewer) return fallbackEmail || 'Administrator';
  return getMemberDisplayName(reviewer) || reviewer.email || fallbackEmail || 'Administrator';
}

// ── Public: Discovery of enabled reset methods ───────────────────────────────
router.get('/password-reset/options', (req, res) => {
  res.json({
    adminApprovalEnabled: true,
    recoveryCodesEnabled: true,
    emailEnabled: Boolean(sendEmail.isEmailConfigured()),
  });
});

// ── Public: Submit an admin-assisted password reset request (no email) ───────
router.post('/password-reset/request', resetRequestLimiter, async (req, res) => {
  const { identifier, email, memberNumber, tenantId, reason = '' } = req.body || {};
  const cleanIdentifier = String(identifier || email || '').trim();

  if (!cleanIdentifier || cleanIdentifier.length < 3 || cleanIdentifier.length > 160) {
    return res.status(400).json({
      success: false,
      message: 'Please enter your registered email address or username.',
    });
  }

  const cleanReason = typeof reason === 'string' ? reason.trim().slice(0, 300) : '';

  try {
    const matches = await findMatchingUsers({ identifier: cleanIdentifier, memberNumber, tenantId });

    if (matches.length === 0) {
      return res.json({ success: true, message: GENERIC_REQUEST_MESSAGE });
    }

    if (matches.length > 1) {
      return res.status(400).json({
        success: false,
        requiresMemberNumber: true,
        message: 'Multiple accounts match that email. Please provide your Member Number or use your username.',
      });
    }

    const user = matches[0];
    if (user.state && user.state.toLowerCase() !== 'active') {
      return res.json({ success: true, message: GENERIC_REQUEST_MESSAGE });
    }

    const now = new Date();
    const existingPending = await PasswordResetRequest.findOne({
      userId: user._id,
      status: 'pending',
      expiresAt: { $gt: now },
    });

    if (existingPending) {
      // Avoid spamming duplicate rows; refresh reason only if cooldown has elapsed
      if (now.getTime() - existingPending.requestedAt.getTime() > REQUEST_COOLDOWN_MS) {
        existingPending.expiresAt = new Date(now.getTime() + PENDING_REQUEST_TTL_MS);
        if (cleanReason) existingPending.reason = cleanReason;
        await existingPending.save();
      }
      return res.json({ success: true, message: GENERIC_REQUEST_MESSAGE });
    }

    await PasswordResetRequest.create({
      userId: user._id,
      tenantId: user.tenantId,
      userType: user.userType,
      email: user.email,
      username: user.username || '',
      memberNumber: user.memberNumber || '',
      memberName: getMemberDisplayName(user) || user.email,
      phoneNumber: user.phoneNumber || '',
      reason: cleanReason,
      status: 'pending',
      requestedAt: now,
      requestIpHash: hashIp(req),
      expiresAt: new Date(now.getTime() + PENDING_REQUEST_TTL_MS),
    });

    return res.json({ success: true, message: GENERIC_REQUEST_MESSAGE });
  } catch (err) {
    console.error('Password reset request error:', err);
    return res.status(500).json({
      success: false,
      message: 'Unable to submit password reset request. Please try again later.',
    });
  }
});

// ── Public: Self-service reset using a single-use recovery code ──────────────
router.post('/password-reset/verify-recovery-code', recoveryVerifyLimiter, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { identifier, email, memberNumber, tenantId, recoveryCode } = req.body || {};
  const cleanIdentifier = String(identifier || email || '').trim();
  const normalizedCode = normalizeRecoveryCode(recoveryCode);

  if (!cleanIdentifier || !normalizedCode) {
    return res.status(400).json({
      success: false,
      message: 'Please enter your email or username and a recovery code.',
    });
  }

  try {
    const matches = await findMatchingUsers(
      { identifier: cleanIdentifier, memberNumber, tenantId },
      '+recoveryCodes +recoveryCodeFailedAttempts +recoveryCodeLockedUntil'
    );

    if (matches.length === 0) {
      return res.status(401).json({ success: false, message: GENERIC_RECOVERY_ERROR });
    }

    if (matches.length > 1) {
      return res.status(400).json({
        success: false,
        requiresMemberNumber: true,
        message: 'Multiple accounts match that email. Please provide your Member Number or use your username.',
      });
    }

    const user = matches[0];
    if (user.state && user.state.toLowerCase() !== 'active') {
      return res.status(401).json({ success: false, message: GENERIC_RECOVERY_ERROR });
    }

    const now = new Date();
    if (user.recoveryCodeLockedUntil && user.recoveryCodeLockedUntil > now) {
      return res.status(429).json({
        success: false,
        message: 'Too many incorrect recovery code attempts. Try again in 15 minutes or request an administrator reset.',
      });
    }

    const codes = Array.isArray(user.recoveryCodes) ? user.recoveryCodes : [];
    const candidateHash = hashRecoveryCode(user._id, normalizedCode);

    // Check against all unused codes using timing-safe comparison
    let matchedEntry = null;
    for (const entry of codes) {
      if (!entry.usedAt && hashesEqualHex(entry.codeHash, candidateHash)) {
        matchedEntry = entry;
      }
    }

    if (!matchedEntry) {
      const locked = await recordRecoveryCodeFailure(user._id);
      if (locked) {
        return res.status(429).json({
          success: false,
          message: 'Too many incorrect recovery code attempts. Try again in 15 minutes or request an administrator reset.',
        });
      }
      return res.status(401).json({ success: false, message: GENERIC_RECOVERY_ERROR });
    }

    const { rawToken, tokenHash, expiresAt } = generateResetToken(RECOVERY_RESET_TOKEN_TTL_MS);

    // Atomically mark this recovery code as used and issue a 15-minute reset token
    const consumed = await User.findOneAndUpdate(
      {
        _id: user._id,
        state: { $ne: 'Inactive' },
        recoveryCodes: {
          $elemMatch: {
            codeHash: matchedEntry.codeHash,
            usedAt: null,
          },
        },
        $or: [
          { recoveryCodeLockedUntil: null },
          { recoveryCodeLockedUntil: { $lte: now } },
        ],
      },
      {
        $set: {
          'recoveryCodes.$.usedAt': now,
          recoveryCodeFailedAttempts: 0,
          recoveryCodeLockedUntil: null,
          resetPasswordToken: tokenHash,
          resetPasswordExpires: expiresAt,
        },
      },
      { new: true }
    ).select('+recoveryCodes');

    if (!consumed) {
      return res.status(401).json({ success: false, message: GENERIC_RECOVERY_ERROR });
    }

    const remainingCodes = (consumed.recoveryCodes || []).filter((c) => !c.usedAt).length;

    return res.json({
      success: true,
      resetToken: rawToken,
      resetPath: `/reset-password?token=${rawToken}`,
      remainingCodes,
      expiresAt,
    });
  } catch (err) {
    console.error('Verify recovery code error:', err);
    return res.status(500).json({
      success: false,
      message: 'Unable to verify recovery code. Please try again later.',
    });
  }
});

// ── Authenticated: Recovery code status (never exposes hashes or codes) ──────
router.get('/security/recovery-codes/status', verifyToken, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const user = await User.findById(req.user.id).select('+recoveryCodes').lean();
    if (!user) return res.status(404).json({ message: 'User not found.' });

    const codes = Array.isArray(user.recoveryCodes) ? user.recoveryCodes : [];
    const unused = codes.filter((c) => !c.usedAt).length;
    const generatedAt = codes.length > 0 ? codes[0].createdAt : null;

    return res.json({
      total: codes.length,
      unused,
      used: codes.length - unused,
      hasCodes: codes.length > 0,
      generatedAt,
    });
  } catch (err) {
    console.error('Recovery code status error:', err);
    return res.status(500).json({ message: 'Unable to load recovery code status.' });
  }
});

// ── Authenticated: Generate/rotate recovery codes (requires current password) ─
router.post('/security/recovery-codes/generate', verifyToken, securityActionLimiter, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { currentPassword } = req.body || {};

  if (!currentPassword || typeof currentPassword !== 'string') {
    return res.status(400).json({ message: 'Please enter your current password to generate recovery codes.' });
  }

  try {
    const user = await User.findById(req.user.id).select('password mustChangePassword').lean();
    if (!user || user.mustChangePassword || !user.password) {
      return res.status(400).json({ message: 'Please set a permanent password before generating recovery codes.' });
    }

    const isMatch = await comparePassword(currentPassword, user.password);
    if (!isMatch) {
      return res.status(401).json({ message: 'Current password is incorrect.' });
    }

    const { plainCodes, hashedEntries, generatedAt } = generateRecoveryCodeSet(user._id);

    await User.updateOne(
      { _id: user._id },
      {
        $set: {
          recoveryCodes: hashedEntries,
          recoveryCodeFailedAttempts: 0,
          recoveryCodeLockedUntil: null,
        },
      }
    );

    return res.json({
      success: true,
      codes: plainCodes,
      generatedAt,
      warning: 'Save these recovery codes in a safe place now. For security, they will not be shown again.',
    });
  } catch (err) {
    console.error('Generate recovery codes error:', err);
    return res.status(500).json({ message: 'Unable to generate recovery codes.' });
  }
});

// ── Authenticated: Change own password & invalidate all other sessions ───────
router.post('/security/change-password', verifyToken, securityActionLimiter, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { currentPassword, newPassword } = req.body || {};

  if (!currentPassword || typeof currentPassword !== 'string') {
    return res.status(400).json({ message: 'Current password is required.' });
  }

  const policyError = getPasswordPolicyError(newPassword);
  if (policyError) {
    return res.status(400).json({ message: policyError });
  }

  try {
    const user = await User.findById(req.user.id).select('password mustChangePassword');
    if (!user || user.mustChangePassword || !user.password) {
      return res.status(400).json({ message: 'Password cannot be changed in the current account state.' });
    }

    const isMatch = await comparePassword(currentPassword, user.password);
    if (!isMatch) {
      return res.status(401).json({ message: 'Current password is incorrect.' });
    }

    const isSame = await comparePassword(newPassword, user.password);
    if (isSame) {
      return res.status(400).json({ message: 'Choose a new password different from your current password.' });
    }

    user.password = await hashPassword(newPassword);
    user.passwordChangedAt = new Date();
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    user.resetPasswordToken = null;
    user.resetPasswordExpires = null;
    await user.save();

    await PasswordResetRequest.updateMany(
      { userId: user._id, status: { $in: ['pending', 'approved'] } },
      { $set: { status: 'cancelled' } }
    );

    return res.json({
      success: true,
      message: 'Password updated. All active sessions have been signed out — please sign in with your new password.',
    });
  } catch (err) {
    console.error('Change password error:', err);
    return res.status(500).json({ message: 'Unable to change password.' });
  }
});

// ── Admin / Super: Pending reset request count ───────────────────────────────
router.get('/password-reset-requests/pending-count', verifyToken, async (req, res) => {
  const scope = buildReviewerScope(req.user, req.query.tenantId);
  if (!scope) {
    return res.status(403).json({ message: 'Only administrators can view password reset requests.' });
  }
  if (scope === 'FORBIDDEN_TENANT') {
    return res.status(403).json({ message: 'Access denied for this tenant.' });
  }

  try {
    await expireStalePendingRequests(scope);
    const count = await PasswordResetRequest.countDocuments({
      ...scope,
      status: 'pending',
    });
    return res.json({ count });
  } catch (err) {
    console.error('Pending reset count error:', err);
    return res.status(500).json({ message: 'Unable to fetch pending reset request count.' });
  }
});

// ── Admin / Super: List password reset requests ──────────────────────────────
router.get('/password-reset-requests', verifyToken, async (req, res) => {
  const scope = buildReviewerScope(req.user, req.query.tenantId);
  if (!scope) {
    return res.status(403).json({ message: 'Only administrators can view password reset requests.' });
  }
  if (scope === 'FORBIDDEN_TENANT') {
    return res.status(403).json({ message: 'Access denied for this tenant.' });
  }

  const allowedStatuses = ['pending', 'approved', 'rejected', 'completed', 'expired', 'cancelled'];
  const statusFilter = typeof req.query.status === 'string' ? req.query.status.toLowerCase() : 'pending';
  const query = { ...scope };
  if (statusFilter !== 'all' && allowedStatuses.includes(statusFilter)) {
    query.status = statusFilter;
  }

  try {
    await expireStalePendingRequests(scope);
    const requests = await PasswordResetRequest.find(query)
      .select('-requestIpHash')
      .sort({ requestedAt: -1 })
      .limit(100)
      .lean();

    const pendingCount = await PasswordResetRequest.countDocuments({
      ...scope,
      status: 'pending',
    });

    return res.json({ requests, pendingCount });
  } catch (err) {
    console.error('List reset requests error:', err);
    return res.status(500).json({ message: 'Unable to load password reset requests.' });
  }
});

// ── Admin / Super: Approve a pending reset request ───────────────────────────
router.post('/password-reset-requests/:id/approve', verifyToken, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!req.user || !['admin', 'super'].includes(req.user.userType)) {
    return res.status(403).json({ message: 'Only administrators can approve password reset requests.' });
  }

  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ message: 'Invalid reset request ID.' });
  }

  const method = req.body?.method === 'temporary_password' ? 'temporary_password' : 'reset_link';
  const reviewNote = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 300) : '';

  try {
    const existing = await PasswordResetRequest.findById(id).lean();
    if (!existing) {
      return res.status(404).json({ message: 'Reset request not found.' });
    }
    if (!canReviewRequest(req.user, existing)) {
      return res.status(403).json({
        message: 'You are not authorized to approve this password reset request.',
      });
    }

    const now = new Date();
    if (existing.status !== 'pending' || existing.expiresAt <= now) {
      if (existing.status === 'pending' && existing.expiresAt <= now) {
        await PasswordResetRequest.updateOne({ _id: existing._id }, { $set: { status: 'expired' } });
      }
      return res.status(409).json({
        message: 'This reset request is no longer pending or has expired.',
      });
    }

    const targetUser = await User.findById(existing.userId);
    if (!targetUser) {
      await PasswordResetRequest.updateOne({ _id: existing._id }, { $set: { status: 'cancelled' } });
      return res.status(404).json({ message: 'Member account no longer exists.' });
    }
    if (targetUser.state && targetUser.state.toLowerCase() !== 'active') {
      return res.status(400).json({ message: 'Activate this account before approving a password reset.' });
    }

    const reviewerName = await getReviewerDisplayName(req.user.id, req.user.email);

    // Atomically claim the pending request so two admins cannot approve it simultaneously
    const approvedRequest = await PasswordResetRequest.findOneAndUpdate(
      { _id: existing._id, status: 'pending', expiresAt: { $gt: now } },
      {
        $set: {
          status: 'approved',
          reviewedBy: req.user.id,
          reviewedByName: reviewerName,
          reviewedAt: now,
          reviewNote,
          approvalMethod: method,
          expiresAt: new Date(
            now.getTime() + (method === 'temporary_password' ? APPROVED_TEMP_PASSWORD_TTL_MS : APPROVED_RESET_LINK_TTL_MS)
          ),
        },
      },
      { new: true }
    )
      .select('-requestIpHash')
      .lean();

    if (!approvedRequest) {
      return res.status(409).json({ message: 'This reset request has already been processed.' });
    }

    if (method === 'temporary_password') {
      const temporaryPassword = generateTemporaryPassword(12);
      if (!targetUser.username) {
        targetUser.username = await createUniqueUsername(targetUser.firstName, targetUser.lastName, User);
      }
      const expiresAt = new Date(now.getTime() + APPROVED_TEMP_PASSWORD_TTL_MS);
      targetUser.password = await hashPassword(temporaryPassword);
      targetUser.mustChangePassword = true;
      targetUser.temporaryPasswordExpiresAt = expiresAt;
      targetUser.temporaryPasswordFailedAttempts = 0;
      targetUser.temporaryPasswordLockedUntil = null;
      targetUser.passwordChangeTemporaryHash = null;
      targetUser.passwordChangeTokenHash = null;
      targetUser.passwordChangeTokenExpiresAt = null;
      targetUser.resetPasswordToken = null;
      targetUser.resetPasswordExpires = null;
      targetUser.tokenVersion = (targetUser.tokenVersion || 0) + 1;
      await targetUser.save();

      return res.json({
        success: true,
        method: 'temporary_password',
        temporaryPassword,
        username: targetUser.username,
        memberName: getMemberDisplayName(targetUser),
        expiresAt,
        request: approvedRequest,
      });
    }

    // Default: one-time high-entropy reset link (valid 2 hours)
    const { rawToken, tokenHash, expiresAt } = generateResetToken(APPROVED_RESET_LINK_TTL_MS);
    targetUser.resetPasswordToken = tokenHash;
    targetUser.resetPasswordExpires = expiresAt;
    targetUser.tokenVersion = (targetUser.tokenVersion || 0) + 1;
    await targetUser.save();

    const resetPath = `/reset-password?token=${rawToken}`;
    const resetLink = buildClientUrl(resetPath);

    return res.json({
      success: true,
      method: 'reset_link',
      resetPath,
      resetLink,
      memberName: getMemberDisplayName(targetUser),
      expiresAt,
      request: approvedRequest,
    });
  } catch (err) {
    console.error('Approve reset request error:', err);
    return res.status(500).json({ message: 'Unable to approve password reset request.' });
  }
});

// ── Admin / Super: Reject a pending reset request ────────────────────────────
router.post('/password-reset-requests/:id/reject', verifyToken, async (req, res) => {
  if (!req.user || !['admin', 'super'].includes(req.user.userType)) {
    return res.status(403).json({ message: 'Only administrators can reject password reset requests.' });
  }

  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ message: 'Invalid reset request ID.' });
  }

  const reviewNote = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 300) : '';

  try {
    const existing = await PasswordResetRequest.findById(id).lean();
    if (!existing) {
      return res.status(404).json({ message: 'Reset request not found.' });
    }
    if (!canReviewRequest(req.user, existing)) {
      return res.status(403).json({
        message: 'You are not authorized to reject this password reset request.',
      });
    }

    const reviewerName = await getReviewerDisplayName(req.user.id, req.user.email);
    const rejected = await PasswordResetRequest.findOneAndUpdate(
      { _id: existing._id, status: 'pending' },
      {
        $set: {
          status: 'rejected',
          reviewedBy: req.user.id,
          reviewedByName: reviewerName,
          reviewedAt: new Date(),
          reviewNote,
        },
      },
      { new: true }
    )
      .select('-requestIpHash')
      .lean();

    if (!rejected) {
      return res.status(409).json({ message: 'This reset request has already been processed.' });
    }

    return res.json({ success: true, request: rejected });
  } catch (err) {
    console.error('Reject reset request error:', err);
    return res.status(500).json({ message: 'Unable to reject password reset request.' });
  }
});

module.exports = router;
