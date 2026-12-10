const express = require('express');
const router = express.Router();
const User = require('../models/user');
const Tenant = require('../models/tenantModel');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { ensureTenantDefaults } = require('../config/tenantTypes');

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
