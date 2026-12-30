const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const User = require('../models/user');
const Tenant = require('../models/tenantModel');
const jwt = require('jsonwebtoken');
const { ensureTenantDefaults } = require('../config/tenantTypes');
const { createUniqueUsername } = require('../utils/username');
const { comparePassword } = require('../utils/passwordHash');
const PASSWORD_CHANGE_TOKEN_TTL_MS = 15 * 60 * 1000;
const TEMP_PASSWORD_MAX_ATTEMPTS = 5;
const TEMP_PASSWORD_LOCKOUT_MS = 15 * 60 * 1000;

function hashPasswordChangeToken(token) {
    return crypto.createHash('sha256').update(token).digest('hex');
}

function escapeRegex(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function recordTemporaryPasswordFailure(userId) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
        const current = await User.findById(userId)
            .select('+temporaryPasswordFailedAttempts +temporaryPasswordLockedUntil')
            .lean();
        if (!current) throw new Error('Unable to record temporary password attempt.');

        const now = new Date();
        const lockExpired = current.temporaryPasswordLockedUntil &&
            current.temporaryPasswordLockedUntil <= now;
        const storedAttempts = current.temporaryPasswordFailedAttempts || 0;
        const attempts = lockExpired ? 0 : storedAttempts;
        const nextAttempts = attempts + 1;
        const lockedUntil = nextAttempts >= TEMP_PASSWORD_MAX_ATTEMPTS
            ? new Date(now.getTime() + TEMP_PASSWORD_LOCKOUT_MS)
            : null;
        const attemptFilter = {
            _id: userId,
            temporaryPasswordFailedAttempts: storedAttempts === 0
                ? { $in: [0, null] }
                : storedAttempts,
            temporaryPasswordLockedUntil: current.temporaryPasswordLockedUntil || null,
        };
        const result = await User.updateOne(attemptFilter, {
            $set: {
                temporaryPasswordFailedAttempts: nextAttempts,
                temporaryPasswordLockedUntil: lockedUntil,
            },
        });

        if (result.modifiedCount) return Boolean(lockedUntil);
    }

    throw new Error('Unable to record temporary password attempt.');
}

// Login route
router.post('/login', async (req, res) => {
    const { password, tenantId } = req.body;
    const identifier = String(req.body.identifier || req.body.email || req.body.username || '').trim();

    if (!identifier || !password) {
        return res.status(400).json({ success: false, message: 'Email or username and password are required' });
    }

    try {
        const lowerIdentifier = identifier.toLowerCase();
        const tenantFilter = tenantId ? { tenantId } : {};

        let user = await User.findOne({
            ...tenantFilter,
            email: lowerIdentifier,
        }).select('+temporaryPasswordFailedAttempts +temporaryPasswordLockedUntil').lean();

        if (!user) {
            user = await User.findOne({
                ...tenantFilter,
                email: { $regex: new RegExp(`^${escapeRegex(identifier)}$`, 'i') },
            }).select('+temporaryPasswordFailedAttempts +temporaryPasswordLockedUntil').lean();
        }

        if (!user) {
            user = await User.findOne({
                ...tenantFilter,
                username: lowerIdentifier,
            }).select('+temporaryPasswordFailedAttempts +temporaryPasswordLockedUntil').lean();
        }

        if (!user) {
            return res.status(401).json({ success: false, message: 'Invalid email/username or password' });
        }

        if (user.state && user.state.toLowerCase() !== 'active') {
            return res.status(403).json({ success: false, message: 'Your account is inactive. Contact an administrator.' });
        }

        if (user.mustChangePassword && !user.password) {
            return res.status(401).json({
                success: false,
                message: 'This temporary password has already been used. Ask your tenant administrator for a new one.',
            });
        }

        if (
            user.mustChangePassword &&
            user.temporaryPasswordLockedUntil &&
            user.temporaryPasswordLockedUntil > new Date()
        ) {
            return res.status(429).json({
                success: false,
                message: 'Too many incorrect temporary password attempts. Try again in 15 minutes or ask an administrator to issue a new password.',
            });
        }

        // Validate password
        const isMatch = await comparePassword(password, user.password || '');
        if (!isMatch) {
            if (user.mustChangePassword) {
                const locked = await recordTemporaryPasswordFailure(user._id);
                if (locked) {
                    return res.status(429).json({
                        success: false,
                        message: 'Too many incorrect temporary password attempts. Try again in 15 minutes or ask an administrator to issue a new password.',
                    });
                }
            }
            return res.status(401).json({ success: false, message: 'Invalid password' });
        }

        if (!user.username) {
            const username = await createUniqueUsername(user.firstName, user.lastName, User);
            await User.updateOne(
                { _id: user._id, $or: [{ username: { $exists: false } }, { username: null }] },
                { $set: { username } }
            );
            const updatedUser = await User.findById(user._id).select('username').lean();
            user.username = updatedUser?.username || username;
        }

        // Strip sensitive fields
        const {
            password: _password,
            resetPasswordToken: _resetToken,
            resetPasswordExpires: _resetExpires,
            mustChangePassword: _mustChangePassword,
            temporaryPasswordExpiresAt: _temporaryPasswordExpiresAt,
            temporaryPasswordFailedAttempts: _temporaryPasswordFailedAttempts,
            temporaryPasswordLockedUntil: _temporaryPasswordLockedUntil,
            passwordChangeTokenHash: _passwordChangeTokenHash,
            passwordChangeTokenExpiresAt: _passwordChangeTokenExpiresAt,
            passwordChangeTemporaryHash: _passwordChangeTemporaryHash,
            recoveryCodes: _recoveryCodes,
            recoveryCodeFailedAttempts: _recoveryCodeFailedAttempts,
            recoveryCodeLockedUntil: _recoveryCodeLockedUntil,
            tokenVersion: _tokenVersion,
            passwordChangedAt: _passwordChangedAt,
            ...userData
        } = user;

        const tokenPayload = {
            id: user._id,
            email: user.email,
            userType: user.userType,
            permissions: Array.isArray(user.permissions) ? user.permissions : [],
            tokenVersion: user.tokenVersion ?? 0,
        };

        // If normal tenant user, confirm tenant exists and attach tenantId
        if (user.userType !== 'super') {
            const tenant = await Tenant.findOne({ tenantId: user.tenantId });
            if (!tenant) {
                return res.status(404).json({ success: false, message: 'Tenant not found' });
            }
            await ensureTenantDefaults(tenant, Tenant);
            tokenPayload.tenantId = tenant.tenantId;
            tokenPayload.tenantSlug = tenant.slug || tenant.tenantId;
        }

        if (user.mustChangePassword) {
            if (
                !user.temporaryPasswordExpiresAt ||
                user.temporaryPasswordExpiresAt <= new Date()
            ) {
                return res.status(401).json({
                    success: false,
                    message: 'This temporary password has expired. Ask your tenant administrator for a new one.',
                });
            }

            const passwordChangeToken = crypto.randomBytes(32).toString('hex');
            const passwordChangeTokenExpiresAt = new Date(Date.now() + PASSWORD_CHANGE_TOKEN_TTL_MS);
            const consumedUser = await User.findOneAndUpdate(
                {
                    _id: user._id,
                    password: user.password,
                    mustChangePassword: true,
                    temporaryPasswordExpiresAt: { $gt: new Date() },
                    $or: [
                        { temporaryPasswordLockedUntil: null },
                        { temporaryPasswordLockedUntil: { $lte: new Date() } },
                    ],
                    state: { $ne: 'Inactive' },
                },
                {
                    $unset: { password: 1, temporaryPasswordExpiresAt: 1 },
                    $set: {
                        passwordChangeTemporaryHash: user.password,
                        passwordChangeTokenHash: hashPasswordChangeToken(passwordChangeToken),
                        passwordChangeTokenExpiresAt,
                        temporaryPasswordFailedAttempts: 0,
                        temporaryPasswordLockedUntil: null,
                    },
                },
                { new: true }
            ).select('_id');

            if (!consumedUser) {
                return res.status(401).json({
                    success: false,
                    message: 'This temporary password has already been used. Ask your tenant administrator for a new one.',
                });
            }

            return res.json({
                success: true,
                requiresPasswordChange: true,
                passwordChangeToken,
                user: {
                    _id: user._id,
                    email: user.email,
                    username: user.username,
                    firstName: user.firstName,
                    lastName: user.lastName,
                    spouseFirstName: user.spouseFirstName,
                    spouseLastName: user.spouseLastName,
                    userType: user.userType,
                    state: user.state,
                },
                tenantId: tokenPayload.tenantId,
                tenantSlug: tokenPayload.tenantSlug,
            });
        }

        const token = jwt.sign(
            tokenPayload,
            process.env.JWT_SECRET || 'your_jwt_secret',
            { expiresIn: '1d' }
        );

        return res.json({
            success: true,
            message: `${user.userType === 'super' ? 'Super user' : 'User'} logged in successfully`,
            user: userData,
            tenantId: tokenPayload.tenantId,
            tenantSlug: tokenPayload.tenantSlug,
            accessToken: token,
        });

    } catch (err) {
        console.error('Login error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

module.exports = router;
