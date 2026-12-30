const express = require('express');
const crypto = require('crypto');
const Counter = require('../models/counter');
const Tenant = require('../models/tenantModel');
const router = express.Router();
const jwt = require('jsonwebtoken');
const sendEmail = require('../utils/sendEmail');
const User = require('../models/user');
const PasswordResetRequest = require('../models/passwordResetRequest');
const Contribution = require('../models/contributionModel');
const CaseContribution = require('../models/caseContribution');
const { verifyToken } = require('../middleware/authMiddleware');
const mongoose = require('mongoose');
const { getPasswordPolicyError } = require('../utils/passwordPolicy');
const { createMemberNumber } = require('../utils/memberNumber');
const { createUniqueUsername } = require('../utils/username');
const { getMemberDisplayName } = require('../utils/memberName');
const { generateTemporaryPassword } = require('../utils/temporaryPassword');
const { hashPassword, comparePassword } = require('../utils/passwordHash');
const { createRateLimiter } = require('../utils/rateLimiter');

const RESET_TOKEN_TTL_MS = 60 * 60 * 1000; // 1 hour
const TEMPORARY_PASSWORD_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const GENERIC_FORGOT_MESSAGE =
  'If an account matches those details, a password reset link has been sent to your email.';

const forgotEmailLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: 'Too many password reset requests. Please try again in 15 minutes.',
});

const resetSubmitLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: 'Too many password reset attempts. Please try again in 15 minutes.',
});

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hashResetToken(rawToken) {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

function buildClientUrl(path) {
  const baseUrl = (process.env.CLIENT_URL || 'https://chamasmart.vercel.app').replace(/\/+$/, '');
  return `${baseUrl}${path}`;
}

function isLocalResetAllowed(req) {
  if (process.env.NODE_ENV === 'production') return false;
  if (sendEmail.isEmailConfigured()) return false;

  const clientUrl = (process.env.CLIENT_URL || '').trim();
  const isLocalClient = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/i.test(clientUrl);
  if (!isLocalClient) return false;

  const host = (req.headers.host || '').split(':')[0].toLowerCase();
  const isLocalHost = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  const ip = req.ip || req.socket?.remoteAddress || '';
  const isLoopbackIp = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';

  return isLocalHost && isLoopbackIp;
}

async function findMatchingResetUsers({ email, memberNumber, tenantId }) {
  const cleanEmail = email.trim();
  const query = {
    email: { $regex: new RegExp(`^${escapeRegex(cleanEmail)}$`, 'i') },
  };

  if (memberNumber && memberNumber.trim()) {
    query.memberNumber = {
      $regex: new RegExp(`^${escapeRegex(memberNumber.trim())}$`, 'i'),
    };
  }

  if (tenantId && tenantId.trim()) {
    query.tenantId = {
      $regex: new RegExp(`^${escapeRegex(tenantId.trim())}$`, 'i'),
    };
  }

  return User.find(query);
}

async function issuePasswordReset(user, { allowLocalFallback = false } = {}) {
  const rawToken = crypto.randomBytes(32).toString('hex');
  user.resetPasswordToken = hashResetToken(rawToken);
  user.resetPasswordExpires = new Date(Date.now() + RESET_TOKEN_TTL_MS);
  await user.save();

  const resetPath = `/reset-password?token=${rawToken}`;
  const resetLink = buildClientUrl(resetPath);

  if (allowLocalFallback) {
    console.log(`[LOCAL RESET] Password reset link for ${user.email}: ${resetLink}`);
    return { localMode: true, resetPath, resetLink };
  }

  const greeting = user.firstName ? `Hello ${user.firstName},` : 'Hello,';
  const textBody = [
    greeting,
    '',
    'A password reset was requested for your ChamaSmart account.',
    'Please click the link below to set your new password (valid for 1 hour):',
    resetLink,
    '',
    'If you did not make this request, you can safely ignore this email.',
  ].join('\n');

  const htmlBody = `
    <p>${greeting}</p>
    <p>A password reset was requested for your ChamaSmart account.</p>
    <p>Click the button below to set your new password (valid for 1 hour):</p>
    <p><a href="${resetLink}" style="display:inline-block;padding:10px 18px;background:#2563eb;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600;">Reset Password</a></p>
    <p>Or copy and paste this link into your browser:<br/><a href="${resetLink}">${resetLink}</a></p>
    <p>If you did not make this request, you can safely ignore this email.</p>
  `;

  try {
    await sendEmail(user.email, 'Reset Your Password - ChamaSmart', textBody, htmlBody);
    return { localMode: false };
  } catch (err) {
    // Clear the stored token if email dispatch failed
    user.resetPasswordToken = null;
    user.resetPasswordExpires = null;
    await user.save();
    throw err;
  }
}

// Register user
router.post('/register', verifyToken, async (req, res) => {
  const {
    tenantId: requestedTenantId,
    firstName,
    middleName,
    lastName,
    membershipType = 'individual',
    spouseFirstName = '',
    spouseLastName = '',
    email,
    phoneNumber,
    password,
    userType = 'user',
    permissions: requestedPermissions = [],
  } = req.body;

  if (!req.user || !['admin', 'super'].includes(req.user.userType)) {
    return res.status(403).json({ message: 'Only tenant administrators can create users.' });
  }

  const tenantId = req.user.userType === 'super' ? requestedTenantId : req.user.tenantId;
  if (
    typeof tenantId !== 'string' ||
    !tenantId.trim() ||
    (req.user.userType !== 'super' && requestedTenantId !== tenantId)
  ) {
    return res.status(403).json({ message: 'You cannot create users for this tenant.' });
  }

  const passwordError = getPasswordPolicyError(password);
  if (passwordError) return res.status(400).json({ message: passwordError });
  if (!['user', 'admin', 'treasurer', 'secretary'].includes(userType)) {
    return res.status(400).json({ message: 'User role must be Member, Secretary, Treasurer, or Admin.' });
  }
  if (!['individual', 'joint'].includes(membershipType)) {
    return res.status(400).json({ message: 'Membership type must be individual or joint.' });
  }
  if (membershipType === 'joint' && userType !== 'user') {
    return res.status(400).json({ message: 'Joint memberships must use the Member role.' });
  }
  if (
    membershipType === 'joint' &&
    (typeof spouseFirstName !== 'string' ||
      !spouseFirstName.trim() ||
      typeof spouseLastName !== 'string' ||
      !spouseLastName.trim())
  ) {
    return res.status(400).json({ message: 'Both partner names are required for a joint membership.' });
  }
  if (!email || typeof email !== 'string' || !email.trim().includes('@')) {
    return res.status(400).json({ message: 'Please provide a valid email address.' });
  }

  // Validate and sanitise explicit permissions
  const VALID_PERMISSIONS = [
    'contributions:read', 'contributions:write',
    'expenses:read', 'expenses:write',
    'dashboard:read',
    'cases:read', 'cases:write',
    'members:read', 'members:write',
  ];
  if (!Array.isArray(requestedPermissions)) {
    return res.status(400).json({ message: 'Permissions must be an array.' });
  }
  const invalidPerms = requestedPermissions.filter((p) => !VALID_PERMISSIONS.includes(p));
  if (invalidPerms.length > 0) {
    return res.status(400).json({ message: `Unknown permissions: ${invalidPerms.join(', ')}.` });
  }
  // Strip any permissions the role already has by default — no need to store redundant grants
  const { ROLE_DEFAULT_PERMISSIONS } = require('../middleware/authMiddleware');
  const roleDefaults = ROLE_DEFAULT_PERMISSIONS[userType] || new Set();
  const extraPermissions = roleDefaults.has('*')
    ? []
    : requestedPermissions.filter((p) => !roleDefaults.has(p));

  try {
    const tenant = await Tenant.findOne({ tenantId }).select('name').lean();
    if (!tenant) return res.status(404).json({ message: 'Tenant not found.' });

    const cleanEmail = email.trim().toLowerCase();
    // Check if user already exists under this tenant
    const existingUser = await User.findOne({
      tenantId,
      email: { $regex: new RegExp(`^${escapeRegex(cleanEmail)}$`, 'i') },
    });
    if (existingUser) return res.status(409).json({ message: 'User already exists' });

    // Get or create tenant-specific counter for memberNumber
    const counter = await Counter.findOneAndUpdate(
      { tenantId, name: 'memberNumber' },
      { $inc: { value: 1 } },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );

    const memberNumber = createMemberNumber(tenant.name, counter.value);
    const username = await createUniqueUsername(firstName, lastName, User);

    const newUser = new User({
      tenantId,
      firstName,
      middleName,
      lastName,
      membershipType,
      spouseFirstName: membershipType === 'joint' ? spouseFirstName.trim() : '',
      spouseLastName: membershipType === 'joint' ? spouseLastName.trim() : '',
      username,
      email: cleanEmail,
      phoneNumber,
      userType,
      permissions: extraPermissions,
      memberNumber,
      password: await hashPassword(password),
      mustChangePassword: true,
      temporaryPasswordExpiresAt: new Date(Date.now() + TEMPORARY_PASSWORD_TTL_MS),
      createdAt: new Date(),
    });

    await newUser.save();

    res.status(201).json({
      message: 'User created. Share the temporary password securely; it can be used once and expires in 7 days.',
      memberNumber,
      username,
      memberName: getMemberDisplayName(newUser),
      membershipType,
      temporaryPasswordExpiresAt: newUser.temporaryPasswordExpiresAt,
    });
  } catch (error) {
    console.error('Error registering user:', error.message);
    res.status(500).json({ message: 'Error registering user', error: error.message });
  }
});

// Set password
router.post('/set-password', async (req, res) => {
  const { token, password } = req.body;
  const passwordError = getPasswordPolicyError(password);
  if (passwordError) return res.status(400).json({ message: passwordError });

  let decoded;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET);
  } catch (err) {
    return res.status(400).json({ message: 'Invalid or expired token' });
  }

  try {
    const { email, tenantId } = decoded;
    const user = await User.findOneAndUpdate(
      { email, tenantId, password: null },
      {
        $set: {
          password: await hashPassword(password),
          mustChangePassword: false,
          temporaryPasswordExpiresAt: null,
          passwordChangeTemporaryHash: null,
          passwordChangeTokenHash: null,
          passwordChangeTokenExpiresAt: null,
        },
      },
      { new: true }
    ).select('_id');

    if (!user) {
      return res.status(400).json({ message: 'This password setup link was already used or is invalid.' });
    }

    return res.json({ message: 'Password set successfully' });
  } catch (err) {
    console.error('Set password error:', err);
    return res.status(500).json({ message: 'Unable to set password. Please try again.' });
  }
});

router.post('/complete-password-change', async (req, res) => {
  const { token, password } = req.body;
  const passwordError = getPasswordPolicyError(password);
  if (passwordError) return res.status(400).json({ message: passwordError });
  if (typeof token !== 'string' || !token.trim()) {
    return res.status(400).json({ message: 'A valid one-time password change token is required.' });
  }

  try {
    const challengeQuery = {
      passwordChangeTokenHash: hashResetToken(token.trim()),
      passwordChangeTokenExpiresAt: { $gt: new Date() },
      mustChangePassword: true,
    };
    const changeSession = await User.findOne(challengeQuery)
      .select('_id passwordChangeTemporaryHash')
      .lean();

    if (!changeSession) {
      return res.status(400).json({
        message: 'This password change session is invalid or expired. Ask your tenant administrator for a new temporary password.',
      });
    }

    if (
      changeSession.passwordChangeTemporaryHash &&
      await comparePassword(password, changeSession.passwordChangeTemporaryHash)
    ) {
      return res.status(400).json({ message: 'Choose a password different from the temporary password.' });
    }

    const now = new Date();
    const updatedUser = await User.findOneAndUpdate(
      { ...challengeQuery, _id: changeSession._id },
      {
        $set: {
          password: await hashPassword(password),
          mustChangePassword: false,
          temporaryPasswordExpiresAt: null,
          passwordChangeTemporaryHash: null,
          passwordChangeTokenHash: null,
          passwordChangeTokenExpiresAt: null,
          passwordChangedAt: now,
        },
        $inc: { tokenVersion: 1 },
      },
      { new: true }
    ).select('_id');

    if (!updatedUser) {
      return res.status(400).json({
        message: 'This password change session is invalid or expired. Ask your tenant administrator for a new temporary password.',
      });
    }

    await PasswordResetRequest.updateMany(
      { userId: updatedUser._id, status: 'approved' },
      { $set: { status: 'completed', completedAt: now } }
    );
    await PasswordResetRequest.updateMany(
      { userId: updatedUser._id, status: 'pending' },
      { $set: { status: 'cancelled' } }
    );

    return res.json({ success: true, message: 'Password changed. Sign in with your new password.' });
  } catch (err) {
    console.error('Complete password change error:', err);
    return res.status(500).json({ message: 'Unable to change password. Please try again.' });
  }
});

// POST /api/forgot-password - Optional email reset when SMTP is configured (or local loopback fallback in dev)
router.post('/forgot-password', forgotEmailLimiter, async (req, res) => {
  const { email, memberNumber, tenantId } = req.body;

  if (!email || typeof email !== 'string' || !email.trim().includes('@')) {
    return res.status(400).json({ message: 'Please provide a valid email address' });
  }

  try {
    const localAllowed = isLocalResetAllowed(req);
    if (!sendEmail.isEmailConfigured() && !localAllowed) {
      return res.status(503).json({
        emailConfigured: false,
        message: 'Email reset is not available right now. Please request an administrator reset or use a recovery code.',
      });
    }

    const matches = await findMatchingResetUsers({ email, memberNumber, tenantId });

    if (matches.length === 0) {
      if (localAllowed) {
        return res.status(404).json({ message: 'No account found matching that email.' });
      }
      return res.json({ success: true, message: GENERIC_FORGOT_MESSAGE });
    }

    if (matches.length > 1) {
      return res.status(400).json({
        message: 'Multiple accounts match this email. Please also provide your Member Number.',
        requiresMemberNumber: true,
      });
    }

    const user = matches[0];
    if (user.state && user.state.toLowerCase() !== 'active') {
      if (localAllowed) {
        return res.status(403).json({ message: 'This account is inactive. Contact an administrator.' });
      }
      return res.json({ success: true, message: GENERIC_FORGOT_MESSAGE });
    }

    const result = await issuePasswordReset(user, { allowLocalFallback: localAllowed });
    if (result.localMode) {
      return res.json({
        success: true,
        localMode: true,
        resetPath: result.resetPath,
        resetLink: result.resetLink,
        message: 'Local mode active (no email server configured). Click below to set your new password.',
      });
    }

    return res.json({ success: true, message: GENERIC_FORGOT_MESSAGE });
  } catch (err) {
    console.error('Forgot password error:', err);
    if (err.code === 'EMAIL_NOT_CONFIGURED') {
      return res.status(503).json({ message: err.message });
    }
    return res.status(500).json({ message: 'Failed to send password reset email. Please try again later.' });
  }
});

// GET /api/reset-password/verify?token=... - Validate reset token before rendering form
router.get('/reset-password/verify', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { token } = req.query;

  if (!token || typeof token !== 'string') {
    return res.status(400).json({ valid: false, message: 'Reset token is missing.' });
  }

  try {
    const user = await User.findOne({
      resetPasswordToken: hashResetToken(token.trim()),
      resetPasswordExpires: { $gt: new Date() },
    }).select('_id');

    if (!user) {
      return res.status(400).json({
        valid: false,
        message: 'Reset link is invalid or has expired. Please request a new one.',
      });
    }

    return res.json({ valid: true });
  } catch (err) {
    console.error('Verify reset token error:', err);
    return res.status(500).json({ valid: false, message: 'Unable to verify reset link.' });
  }
});

// POST /api/reset-password
router.post('/reset-password', resetSubmitLimiter, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { token, email, memberNumber, tenantId, newPassword } = req.body;

  try {
    // Allow legacy direct request without token ONLY when email service is configured
    if (!token && email) {
      if (!sendEmail.isEmailConfigured()) {
        return res.status(400).json({
          message: 'A valid password reset token is required. Use an administrator reset request or recovery code.',
        });
      }

      if (typeof email !== 'string' || !email.trim().includes('@')) {
        return res.status(400).json({ message: 'Please provide a valid email address' });
      }

      const matches = await findMatchingResetUsers({ email, memberNumber, tenantId });
      if (matches.length > 1) {
        return res.status(400).json({
          message: 'Multiple accounts match this email. Please also provide your Member Number.',
          requiresMemberNumber: true,
        });
      }

      if (matches.length === 1 && (!matches[0].state || matches[0].state.toLowerCase() === 'active')) {
        await issuePasswordReset(matches[0]);
      }

      return res.json({ success: true, message: GENERIC_FORGOT_MESSAGE });
    }

    if (!token || typeof token !== 'string') {
      return res.status(400).json({ message: 'A valid password reset token is required.' });
    }

    const passwordError = getPasswordPolicyError(newPassword);
    if (passwordError) return res.status(400).json({ message: passwordError });

    const tokenHash = hashResetToken(token.trim());
    const now = new Date();
    const existingUser = await User.findOne({
      resetPasswordToken: tokenHash,
      resetPasswordExpires: { $gt: now },
    }).select('_id password');

    if (!existingUser) {
      return res.status(400).json({
        message: 'Reset token is invalid or has expired. Please request a new reset link.',
      });
    }

    if (existingUser.password && await comparePassword(newPassword, existingUser.password)) {
      return res.status(400).json({
        message: 'Choose a new password different from your current password.',
      });
    }

    const updatedUser = await User.findOneAndUpdate(
      {
        _id: existingUser._id,
        resetPasswordToken: tokenHash,
        resetPasswordExpires: { $gt: now },
      },
      {
        $set: {
          password: await hashPassword(newPassword),
          mustChangePassword: false,
          temporaryPasswordExpiresAt: null,
          temporaryPasswordFailedAttempts: 0,
          temporaryPasswordLockedUntil: null,
          passwordChangeTemporaryHash: null,
          passwordChangeTokenHash: null,
          passwordChangeTokenExpiresAt: null,
          resetPasswordToken: null,
          resetPasswordExpires: null,
          passwordChangedAt: now,
        },
        $inc: { tokenVersion: 1 },
      },
      { new: true }
    ).select('_id');

    if (!updatedUser) {
      return res.status(400).json({
        message: 'Reset token is invalid or has expired. Please request a new reset link.',
      });
    }

    await PasswordResetRequest.updateMany(
      { userId: updatedUser._id, status: 'approved' },
      { $set: { status: 'completed', completedAt: now } }
    );
    await PasswordResetRequest.updateMany(
      { userId: updatedUser._id, status: 'pending' },
      { $set: { status: 'cancelled' } }
    );

    return res.json({ success: true, message: 'Password reset successfully. You can now log in.' });
  } catch (err) {
    console.error('Reset error:', err);
    if (err.code === 'EMAIL_NOT_CONFIGURED') {
      return res.status(503).json({ message: err.message });
    }
    return res.status(500).json({ message: 'Internal server error' });
  }
});

router.post('/users/:id/temporary-password', verifyToken, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!req.user || !['admin', 'super'].includes(req.user.userType)) {
    return res.status(403).json({ message: 'Only tenant administrators can issue temporary passwords.' });
  }

  const tenantId = req.user.userType === 'super' ? req.body.tenantId : req.user.tenantId;
  if (
    typeof tenantId !== 'string' ||
    !tenantId.trim() ||
    (req.user.userType !== 'super' && req.body.tenantId && req.body.tenantId !== tenantId)
  ) {
    return res.status(403).json({ message: 'You cannot reset passwords for this tenant.' });
  }

  try {
    const user = await User.findOne({
      tenantId,
      $or: [
        { _id: mongoose.Types.ObjectId.isValid(req.params.id) ? req.params.id : null },
        { memberNumber: req.params.id },
      ],
    });

    if (!user) return res.status(404).json({ message: 'Member not found.' });
    if (String(user._id) === String(req.user.id)) {
      return res.status(400).json({ message: 'Use the Security page to change your own password.' });
    }
    if (req.user.userType !== 'super' && ['admin', 'super'].includes(user.userType)) {
      return res.status(403).json({ message: 'Only a platform super administrator can reset an admin password.' });
    }
    if (user.state && user.state.toLowerCase() !== 'active') {
      return res.status(400).json({ message: 'Activate this member before issuing a temporary password.' });
    }

    const temporaryPassword = generateTemporaryPassword(12);
    if (!user.username) {
      user.username = await createUniqueUsername(user.firstName, user.lastName, User);
    }
    const temporaryPasswordExpiresAt = new Date(Date.now() + TEMPORARY_PASSWORD_TTL_MS);
    user.password = await hashPassword(temporaryPassword);
    user.mustChangePassword = true;
    user.temporaryPasswordExpiresAt = temporaryPasswordExpiresAt;
    user.temporaryPasswordFailedAttempts = 0;
    user.temporaryPasswordLockedUntil = null;
    user.passwordChangeTemporaryHash = null;
    user.passwordChangeTokenHash = null;
    user.passwordChangeTokenExpiresAt = null;
    user.resetPasswordToken = null;
    user.resetPasswordExpires = null;
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    await user.save();

    await PasswordResetRequest.updateMany(
      { userId: user._id, status: 'pending' },
      { $set: { status: 'cancelled' } }
    );

    return res.json({
      success: true,
      temporaryPassword,
      username: user.username,
      expiresAt: temporaryPasswordExpiresAt,
    });
  } catch (err) {
    console.error('Issue temporary password error:', err);
    return res.status(500).json({ message: 'Unable to issue a temporary password.' });
  }
});


// Get all users
router.get('/users', verifyToken, async (req, res) => {
  const tenantId = req.user.userType === 'super' ? (req.query.tenantId || req.tenantId) : req.tenantId;

  if (!tenantId) {
    return res.status(400).json({ message: 'tenantId is required' });
  }

  try {
    const users = await User.find({ tenantId })
      .select('-password -resetPasswordToken -resetPasswordExpires -passwordChangeTemporaryHash -passwordChangeTokenHash -passwordChangeTokenExpiresAt -temporaryPasswordExpiresAt')
      .lean();
    res.json(users);
  } catch (err) {
    res.status(500).json({ message: 'Internal server error' });
  }
});

// GET /api/users/by-name?tenantId=xxx&firstName=Jo
router.get('/users/by-name', verifyToken, async (req, res) => {
  try {
    const { tenantId, firstName } = req.query;

    if (!tenantId || !firstName) {
      return res.status(400).json({ message: "tenantId and firstName are required" });
    }

    if (req.user.userType !== 'super' && req.user.tenantId !== tenantId) {
      return res.status(403).json({ message: "Access denied" });
    }

    const matcher = { $regex: escapeRegex(firstName.trim()), $options: "i" };
    const users = await User.find({
      tenantId,
      $or: [
        { firstName: matcher },
        { lastName: matcher },
        { spouseFirstName: matcher },
        { spouseLastName: matcher },
      ],
    })
      .select("firstName lastName spouseFirstName spouseLastName memberNumber phoneNumber email")
      .limit(50)
      .lean();

    res.json(users);
  } catch (error) {
    console.error("❌ Error searching users by name:", error);
    res.status(500).json({ message: "Server error" });
  }
});

// Delete user
router.delete('/users/:id', verifyToken, async (req, res) => {
  const { id } = req.params;
  const tenantId = req.user?.tenantId; // ensure verifyToken attaches tenantId

  try {
    const query = {
      tenantId,
      $or: [
        { _id: mongoose.Types.ObjectId.isValid(id) ? id : null },
        { memberNumber: id }
      ]
    };

    const user = await User.findOneAndDelete(query);

    if (!user) return res.status(404).json({ message: 'User not found' });

    res.json({ message: 'User deleted successfully' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Internal server error' });
  }
});


// Suspend user (set state to Inactive)
router.patch('/users/:id/suspend', verifyToken, async (req, res) => {
  const { id } = req.params;
  const tenantId = req.user?.tenantId; // make sure verifyToken sets req.user

  try {
    const query = {
      tenantId,
      $or: [
        { _id: mongoose.Types.ObjectId.isValid(id) ? id : null },
        { memberNumber: id }
      ]
    };

    const user = await User.findOneAndUpdate(
      query,
      { state: 'Inactive' },
      { new: true }
    ).select('-password -resetPasswordToken -resetPasswordExpires -passwordChangeTemporaryHash -passwordChangeTokenHash -passwordChangeTokenExpiresAt -temporaryPasswordExpiresAt');

    if (!user) return res.status(404).json({ message: 'User not found' });

    res.json({ message: 'User suspended', user });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Internal server error' });
  }
});

// Activate user (set state to Active)
router.patch('/users/:id/activate', verifyToken, async (req, res) => {
  const { id } = req.params;
  const tenantId = req.user?.tenantId;

  try {
    const query = {
      tenantId,
      $or: [
        { _id: mongoose.Types.ObjectId.isValid(id) ? id : null },
        { memberNumber: id }
      ]
    };

    const user = await User.findOneAndUpdate(
      query,
      { state: 'Active' },
      { new: true }
    ).select('-password -resetPasswordToken -resetPasswordExpires -passwordChangeTemporaryHash -passwordChangeTokenHash -passwordChangeTokenExpiresAt -temporaryPasswordExpiresAt');

    if (!user) return res.status(404).json({ message: 'User not found' });

    res.json({ message: 'User activated', user });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Internal server error' });
  }
});

// Update member details
router.patch('/users/:id', verifyToken, async (req, res) => {
  const { id } = req.params;
  if (!req.user || !['admin', 'super'].includes(req.user.userType)) {
    return res.status(403).json({ message: 'Only tenant administrators can edit members.' });
  }

  const tenantId = req.user.userType === 'super'
    ? String(req.body.tenantId || '').trim()
    : req.user.tenantId;
  if (
    !tenantId ||
    (req.user.userType !== 'super' && req.body.tenantId && req.body.tenantId !== tenantId)
  ) {
    return res.status(403).json({ message: 'You cannot edit members for this tenant.' });
  }

  const updates = {};
  for (const field of ['firstName', 'lastName', 'phoneNumber', 'state']) {
    if (req.body[field] !== undefined) updates[field] = req.body[field];
  }

  // Role change
  if (req.body.userType !== undefined) {
    const newUserType = req.body.userType;
    if (!['user', 'admin', 'treasurer', 'secretary'].includes(newUserType)) {
      return res.status(400).json({ message: 'User role must be Member, Secretary, Treasurer, or Admin.' });
    }
    updates.userType = newUserType;
  }

  // Explicit permission grants
  if (req.body.permissions !== undefined) {
    if (!Array.isArray(req.body.permissions)) {
      return res.status(400).json({ message: 'Permissions must be an array.' });
    }
    const VALID_PERMISSIONS = [
      'contributions:read', 'contributions:write',
      'expenses:read', 'expenses:write',
      'dashboard:read',
      'cases:read', 'cases:write',
      'members:read', 'members:write',
    ];
    const invalid = req.body.permissions.filter((p) => !VALID_PERMISSIONS.includes(p));
    if (invalid.length > 0) {
      return res.status(400).json({ message: `Unknown permissions: ${invalid.join(', ')}.` });
    }
    // Strip permissions the new (or existing) role already carries
    const { ROLE_DEFAULT_PERMISSIONS } = require('../middleware/authMiddleware');
    const effectiveUserType = updates.userType || req.body.userType;
    if (effectiveUserType) {
      const roleDefaults = ROLE_DEFAULT_PERMISSIONS[effectiveUserType] || new Set();
      updates.permissions = roleDefaults.has('*')
        ? []
        : req.body.permissions.filter((p) => !roleDefaults.has(p));
    } else {
      updates.permissions = req.body.permissions;
    }
  }

  if (req.body.memberNumber !== undefined) {
    if (typeof req.body.memberNumber !== 'string') {
      return res.status(400).json({ message: 'Member number must be text.' });
    }

    const memberNumber = req.body.memberNumber.trim().toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9-]{0,31}$/.test(memberNumber)) {
      return res.status(400).json({ message: 'Member number must use 1–32 letters, numbers, or hyphens.' });
    }
    updates.memberNumber = memberNumber;
  }

  const query = {
    tenantId,
    $or: [
      { _id: mongoose.Types.ObjectId.isValid(id) ? id : null },
      { memberNumber: id },
    ],
  };
  const safeUserFields =
    '-password -resetPasswordToken -resetPasswordExpires -passwordChangeTemporaryHash -passwordChangeTokenHash -passwordChangeTokenExpiresAt -temporaryPasswordExpiresAt';

  if (updates.memberNumber === undefined) {
    try {
      const user = await User.findOneAndUpdate(query, { $set: updates }, { new: true })
        .select(safeUserFields);
      if (!user) return res.status(404).json({ message: 'User not found.' });
      return res.json({ message: 'User updated', user });
    } catch (err) {
      console.error('Error updating user:', err);
      return res.status(500).json({ message: 'Unable to update member details.' });
    }
  }

  let session;
  try {
    session = await mongoose.startSession();
    let updatedUser;

    await session.withTransaction(async () => {
      const user = await User.findOne(query)
        .select(safeUserFields)
        .session(session);
      if (!user) {
        const error = new Error('User not found.');
        error.statusCode = 404;
        throw error;
      }

      const newMemberNumber = updates.memberNumber;
      if (newMemberNumber !== user.memberNumber) {
        const existingUser = await User.findOne({
          tenantId,
          memberNumber: newMemberNumber,
          _id: { $ne: user._id },
        }).session(session);
        const existingContribution = await Contribution.findOne({
          tenantId,
          memberNumber: newMemberNumber,
        }).session(session);
        const existingCaseContribution = await CaseContribution.findOne({
          tenantId,
          memberNumber: newMemberNumber,
          memberId: { $ne: user._id },
        }).session(session);

        if (existingUser || existingContribution || existingCaseContribution) {
          const error = new Error('That member number is already in use or has existing records.');
          error.statusCode = 409;
          throw error;
        }

        await Contribution.updateMany(
          { tenantId, memberNumber: user.memberNumber },
          { $set: { memberNumber: newMemberNumber } },
          { session }
        );
        await CaseContribution.updateMany(
          { tenantId, memberId: user._id },
          { $set: { memberNumber: newMemberNumber } },
          { session }
        );

        const sequenceMatch = newMemberNumber.match(/(\d+)$/);
        if (sequenceMatch) {
          const sequence = Number(sequenceMatch[1]);
          const tenant = await Tenant.findOne({ tenantId }).select('name').session(session);
          if (tenant && createMemberNumber(tenant.name, sequence) === newMemberNumber) {
            await Counter.updateOne(
              { tenantId, name: 'memberNumber' },
              { $max: { value: sequence } },
              { upsert: true, session }
            );
          }
        }
      }

      Object.assign(user, updates);
      await user.save({ session });
      updatedUser = user.toObject();
    });

    return res.json({ message: 'User updated', user: updatedUser });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ message: err.message });
    if (err.code === 11000) {
      return res.status(409).json({ message: 'That member number is already in use.' });
    }
    console.error('Error updating user:', err);
    return res.status(500).json({ message: 'Unable to update member details.' });
  } finally {
    if (session) await session.endSession();
  }
});

module.exports = router;
