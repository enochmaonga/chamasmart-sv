const jwt = require('jsonwebtoken');
const User = require('../models/user');

const verifyToken = async (req, res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'No token provided' });
  }

  const token = authHeader.split(' ')[1];

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    const dbUser = await User.findById(decoded.id)
      .select('tokenVersion state userType tenantId')
      .lean();

    if (!dbUser) {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }

    if (dbUser.state && dbUser.state.toLowerCase() !== 'active') {
      return res.status(401).json({ error: 'Account is inactive. Please contact an administrator.' });
    }

    if ((decoded.tokenVersion ?? 0) !== (dbUser.tokenVersion ?? 0)) {
      return res.status(401).json({ error: 'Session invalidated after a password change. Please sign in again.' });
    }

    req.user = {
      ...decoded,
      userType: dbUser.userType,
      tenantId: dbUser.tenantId || decoded.tenantId,
    }; // { id, email, userType, tenantId?, permissions?, tokenVersion }

    // Only attach tenantId if it exists (super user won't have one)
    if (req.user.tenantId && req.user.userType !== 'super') {
      req.tenantId = req.user.tenantId;
    } else if (decoded.tenantId) {
      req.tenantId = decoded.tenantId;
    }

    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
};

/**
 * Check whether the current user has a named permission, either because:
 *  - their role inherently carries it, or
 *  - it was explicitly granted in their permissions array.
 *
 * Built-in role grants (what each role always has without explicit permissions):
 *   super      → everything
 *   admin      → everything within their tenant
 *   treasurer  → contributions:read, contributions:write, expenses:read, expenses:write,
 *                dashboard:read, cases:read, cases:write
 *   secretary  → cases:read, cases:write, members:read
 *   user       → contributions:read (own), cases:read (own)
 */
const ROLE_DEFAULT_PERMISSIONS = {
  super: new Set(['*']),
  admin: new Set(['*']),
  treasurer: new Set([
    'contributions:read', 'contributions:write',
    'expenses:read', 'expenses:write',
    'dashboard:read',
    'cases:read', 'cases:write',
    'members:read',
  ]),
  secretary: new Set([
    'cases:read', 'cases:write',
    'members:read',
  ]),
  user: new Set([
    'contributions:read',
    'cases:read',
  ]),
};

function hasPermission(user, permission) {
  if (!user) return false;
  const defaults = ROLE_DEFAULT_PERMISSIONS[user.userType] || new Set();
  if (defaults.has('*') || defaults.has(permission)) return true;
  // Check explicitly granted permissions (stored on JWT as array)
  const extra = Array.isArray(user.permissions) ? user.permissions : [];
  return extra.includes(permission);
}

function requireSuperUser(req, res, next) {
  try {
    if (!req.user || req.user.userType !== 'super') {
      return res.status(403).json({ message: 'Access denied. Super user only.' });
    }
    next();
  } catch (err) {
    console.error('Auth error:', err);
    res.status(401).json({ message: 'Unauthorized' });
  }
}

function requireTenantAdmin(req, res, next) {
  try {
    if (!req.user || req.user.userType !== 'admin') {
      return res.status(403).json({ message: 'Access denied. Tenant admin only.' });
    }
    next();
  } catch (err) {
    console.error('Auth error:', err);
    res.status(401).json({ message: 'Unauthorized' });
  }
}

// Passes if the user's role or explicit permissions include the given permission.
function requirePermission(permission) {
  return function (req, res, next) {
    try {
      if (!hasPermission(req.user, permission)) {
        return res.status(403).json({
          message: `Access denied. '${permission}' permission is required.`,
        });
      }
      next();
    } catch (err) {
      console.error('Auth error:', err);
      res.status(401).json({ message: 'Unauthorized' });
    }
  };
}

// Allows admin, treasurer, and anyone with a financial permission — covers financial read/write.
function requireFinancialRole(req, res, next) {
  try {
    if (!req.user || !['admin', 'treasurer', 'super'].includes(req.user.userType)) {
      // Also allow if the user has an explicit financial permission grant
      if (!hasPermission(req.user, 'contributions:write') && !hasPermission(req.user, 'expenses:write')) {
        return res.status(403).json({
          message: 'Access denied. Only admins and treasurers can perform this action.',
        });
      }
    }
    next();
  } catch (err) {
    console.error('Auth error:', err);
    res.status(401).json({ message: 'Unauthorized' });
  }
}

module.exports = {
  verifyToken,
  requireSuperUser,
  requireTenantAdmin,
  requireFinancialRole,
  requirePermission,
  hasPermission,
  ROLE_DEFAULT_PERMISSIONS,
};
