const express = require('express');
const crypto = require('crypto');
const Counter = require('../models/counter');
const router = express.Router();
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const sendEmail = require('../utils/sendEmail');
const User = require('../models/user');
const { verifyToken } = require('../middleware/authMiddleware');
const mongoose = require('mongoose');

const RESET_TOKEN_TTL_MS = 60 * 60 * 1000; // 1 hour
const GENERIC_FORGOT_MESSAGE =
  'If an account matches those details, a password reset link has been sent to your email.';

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
router.post('/register', async (req, res) => {
  const { tenantId, firstName, middleName, lastName, email, phoneNumber, userType = 'user' } = req.body;

  if (!tenantId) return res.status(400).json({ message: 'tenantId is required' });

  try {
    // Check if user already exists under this tenant
    const existingUser = await User.findOne({ email, tenantId });
    if (existingUser) return res.status(409).json({ message: 'User already exists' });

    // Get or create tenant-specific counter for memberNumber
    const counter = await Counter.findOneAndUpdate(
      { tenantId, name: 'memberNumber' },
      { $inc: { value: 1 } },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );

    // Create memberNumber like MN001, MN002, MN003...
    const memberNumber = `MN${String(counter.value).padStart(3, '0')}`;

    const newUser = new User({
      tenantId,
      firstName,
      middleName,
      lastName,
      email,
      phoneNumber,
      userType,
      memberNumber,
      createdAt: new Date(),
    });

await newUser.save();

// Send password setup email
const token = jwt.sign({ email, tenantId }, process.env.JWT_SECRET, { expiresIn: '24h' });
const link = `https://chamasmart.vercel.app/set-password?token=${token}`;
await sendEmail(email, 'Set Your Password', `Click here to set your password: ${link}`);

res.status(201).json({
  message: 'User created and email sent.',
  memberNumber
});

  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Error registering user', error: error.message });
  }
});

// Set password
router.post('/set-password', async (req, res) => {
  const { token, password } = req.body;

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const { email, tenantId } = decoded;


    const user = await User.findOne({ email, tenantId });
    if (!user) return res.status(404).json({ message: 'User not found' });

    user.password = await bcrypt.hash(password, 10);
    await user.save();

    res.json({ message: 'Password set successfully' });
  } catch (err) {
    res.status(400).json({ message: 'Invalid or expired token' });
  }
});

// POST /api/forgot-password - Send password reset link to user's registered email (or return local reset link on localhost when mail is unconfigured)
router.post('/forgot-password', async (req, res) => {
  const { email, memberNumber, tenantId } = req.body;

  if (!email || typeof email !== 'string' || !email.trim().includes('@')) {
    return res.status(400).json({ message: 'Please provide a valid email address' });
  }

  try {
    const localAllowed = isLocalResetAllowed(req);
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
router.post('/reset-password', async (req, res) => {
  const { token, email, memberNumber, tenantId, newPassword } = req.body;

  try {
    // Allow legacy direct request without token to trigger a reset email
    if (!token && email) {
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

    if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 6) {
      return res.status(400).json({ message: 'New password must be at least 6 characters long.' });
    }

    const user = await User.findOne({
      resetPasswordToken: hashResetToken(token.trim()),
      resetPasswordExpires: { $gt: new Date() },
    });

    if (!user) {
      return res.status(400).json({
        message: 'Reset token is invalid or has expired. Please request a new reset link.',
      });
    }

    user.password = await bcrypt.hash(newPassword, 10);
    user.resetPasswordToken = null;
    user.resetPasswordExpires = null;
    await user.save();

    return res.json({ success: true, message: 'Password reset successfully. You can now log in.' });
  } catch (err) {
    console.error('Reset error:', err);
    if (err.code === 'EMAIL_NOT_CONFIGURED') {
      return res.status(503).json({ message: err.message });
    }
    return res.status(500).json({ message: 'Internal server error' });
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
      .select('-password -resetPasswordToken -resetPasswordExpires')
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

    const users = await User.find({
      tenantId,
      firstName: { $regex: escapeRegex(firstName.trim()), $options: "i" }
    })
      .select("firstName lastName memberNumber phoneNumber email")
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
    );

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
    );

    if (!user) return res.status(404).json({ message: 'User not found' });

    res.json({ message: 'User activated', user });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Internal server error' });
  }
});

//update user details 
router.patch('/users/:id', verifyToken, async (req, res) => {
  const { id } = req.params;
  const tenantId = req.user?.tenantId; // make sure verifyToken sets req.user

  // Only allow updates on these fields
  const allowedFields = ['firstName', 'lastName', 'phoneNumber', 'state'];
  const updates = {};
  for (let key of allowedFields) {
    if (req.body[key] !== undefined) updates[key] = req.body[key];
  }

  try {
    // Find by ObjectId or by memberNumber for custom IDs like MN019
    const query = {
      tenantId,
      $or: [
        { _id: mongoose.Types.ObjectId.isValid(id) ? id : null },
        { memberNumber: id }
      ]
    };

    const user = await User.findOneAndUpdate(query, { $set: updates }, { new: true });

    if (!user) return res.status(404).json({ message: 'User not found' });

    res.json({ message: 'User updated', user });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Internal server error' });
  }
});

module.exports = router;
