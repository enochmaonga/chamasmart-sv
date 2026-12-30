const crypto = require('crypto');

const RECOVERY_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // 32 chars (5 bits/char)
const CODE_GROUPS = 3;
const GROUP_LENGTH = 4; // 12 chars = 60 bits of entropy per single-use code
const DEFAULT_CODE_COUNT = 10;

function getRecoveryPepper() {
  const pepper = process.env.RECOVERY_CODE_PEPPER || process.env.JWT_SECRET;
  if (!pepper) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('RECOVERY_CODE_PEPPER or JWT_SECRET must be set in production.');
    }
    return 'dev-only-recovery-pepper';
  }
  return pepper;
}

function normalizeRecoveryCode(raw) {
  if (typeof raw !== 'string') return '';
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function generateSingleCode() {
  const groups = [];
  for (let g = 0; g < CODE_GROUPS; g += 1) {
    let chunk = '';
    for (let i = 0; i < GROUP_LENGTH; i += 1) {
      chunk += RECOVERY_ALPHABET[crypto.randomInt(RECOVERY_ALPHABET.length)];
    }
    groups.push(chunk);
  }
  return groups.join('-');
}

function hashRecoveryCode(userId, rawCode) {
  const normalized = normalizeRecoveryCode(rawCode);
  return crypto
    .createHmac('sha256', getRecoveryPepper())
    .update(`${String(userId)}:${normalized}`)
    .digest('hex');
}

function generateRecoveryCodeSet(userId, count = DEFAULT_CODE_COUNT) {
  const plainCodes = [];
  const seen = new Set();
  while (plainCodes.length < count) {
    const code = generateSingleCode();
    if (!seen.has(code)) {
      seen.add(code);
      plainCodes.push(code);
    }
  }

  const now = new Date();
  const hashedEntries = plainCodes.map((code) => ({
    codeHash: hashRecoveryCode(userId, code),
    usedAt: null,
    createdAt: now,
  }));

  return { plainCodes, hashedEntries, generatedAt: now };
}

function hashesEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) {
    return false;
  }
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

module.exports = {
  DEFAULT_CODE_COUNT,
  normalizeRecoveryCode,
  hashRecoveryCode,
  generateRecoveryCodeSet,
  hashesEqualHex,
};
