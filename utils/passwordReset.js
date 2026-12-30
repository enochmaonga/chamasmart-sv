const crypto = require('crypto');
const User = require('../models/user');

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hashResetToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken)).digest('hex');
}

function hashIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  const rawIp = typeof forwarded === 'string' && forwarded.trim()
    ? forwarded.split(',')[0].trim()
    : (req.ip || req.socket?.remoteAddress || '');
  if (!rawIp) return null;
  const secret = process.env.JWT_SECRET || 'dev-ip-salt';
  return crypto.createHmac('sha256', secret).update(rawIp).digest('hex');
}

function buildClientUrl(path) {
  const baseUrl = (process.env.CLIENT_URL || 'https://chamasmart.vercel.app').replace(/\/+$/, '');
  return `${baseUrl}${path}`;
}

function generateResetToken(ttlMs) {
  const rawToken = crypto.randomBytes(32).toString('hex');
  return {
    rawToken,
    tokenHash: hashResetToken(rawToken),
    expiresAt: new Date(Date.now() + ttlMs),
  };
}

/**
 * Find users matching an email or username, optionally narrowed by memberNumber and tenantId.
 */
async function findMatchingUsers({ identifier, email, memberNumber, tenantId }, selectFields = '') {
  const cleanIdentifier = String(identifier || email || '').trim();
  if (!cleanIdentifier) return [];

  const lower = cleanIdentifier.toLowerCase();
  const baseQuery = {};

  if (memberNumber && String(memberNumber).trim()) {
    baseQuery.memberNumber = {
      $regex: new RegExp(`^${escapeRegex(String(memberNumber).trim())}$`, 'i'),
    };
  }

  if (tenantId && String(tenantId).trim()) {
    baseQuery.tenantId = {
      $regex: new RegExp(`^${escapeRegex(String(tenantId).trim())}$`, 'i'),
    };
  }

  let query;
  if (cleanIdentifier.includes('@')) {
    query = {
      ...baseQuery,
      email: { $regex: new RegExp(`^${escapeRegex(cleanIdentifier)}$`, 'i') },
    };
  } else {
    query = {
      ...baseQuery,
      username: lower,
    };
  }

  const cursor = User.find(query);
  if (selectFields) cursor.select(selectFields);
  return cursor;
}

module.exports = {
  escapeRegex,
  hashResetToken,
  hashIp,
  buildClientUrl,
  generateResetToken,
  findMatchingUsers,
};
