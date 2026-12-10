const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const User = require('../models/user');
const Tenant = require('../models/tenantModel');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { ensureTenantDefaults } = require('../config/tenantTypes');
const PASSWORD_CHANGE_TOKEN_TTL_MS = 15 * 60 * 1000;

function hashPasswordChangeToken(token) {
    return crypto.createHash('sha256').update(token).digest('hex');
}

function escapeRegex(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Login route
router.post('/login', async (req, res) => {
    const { email, password } = req.body;

    if (!email || !password) {
        return res.status(400).json({ success: false, message: 'Email and password are required' });
    }

    try {
        const cleanEmail = email.trim();
        const lowerEmail = cleanEmail.toLowerCase();

        // Try indexed exact/lowercase match first; fall back to case-insensitive regex only if needed
        let user = await User.findOne({
            email: lowerEmail === cleanEmail ? cleanEmail : { $in: [cleanEmail, lowerEmail] }
        }).lean();

        if (!user) {
            user = await User.findOne({
                email: { $regex: new RegExp(`^${escapeRegex(cleanEmail)}$`, 'i') }
            }).lean();
        }

        if (!user) {
            return res.status(401).json({ success: false, message: `No user found with email "${cleanEmail}"` });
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

        // Validate password
        const isMatch = await bcrypt.compare(password, user.password || '');
        if (!isMatch) {
            return res.status(401).json({ success: false, message: 'Invalid password' });
        }

        // Strip sensitive fields
        const {
            password: _password,
            resetPasswordToken: _resetToken,
            resetPasswordExpires: _resetExpires,
            mustChangePassword: _mustChangePassword,
            temporaryPasswordExpiresAt: _temporaryPasswordExpiresAt,
            passwordChangeTokenHash: _passwordChangeTokenHash,
            passwordChangeTokenExpiresAt: _passwordChangeTokenExpiresAt,
            passwordChangeTemporaryHash: _passwordChangeTemporaryHash,
            ...userData
        } = user;

        const tokenPayload = {
            id: user._id,
            email: user.email,
            userType: user.userType,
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
                    state: { $ne: 'Inactive' },
                },
                {
                    $unset: { password: 1, temporaryPasswordExpiresAt: 1 },
                    $set: {
                        passwordChangeTemporaryHash: user.password,
                        passwordChangeTokenHash: hashPasswordChangeToken(passwordChangeToken),
                        passwordChangeTokenExpiresAt,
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
                    firstName: user.firstName,
                    lastName: user.lastName,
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
