const crypto = require("crypto");
const bcrypt = require("bcrypt");

const HASH_PREFIX = "sha256-bcrypt$";

function preparePassword(password) {
  return crypto.createHash("sha256").update(password, "utf8").digest("hex");
}

async function hashPassword(password) {
  const hash = await bcrypt.hash(preparePassword(password), 12);
  return `${HASH_PREFIX}${hash}`;
}

function comparePassword(password, storedHash) {
  if (storedHash?.startsWith(HASH_PREFIX)) {
    return bcrypt.compare(password ? preparePassword(password) : "", storedHash.slice(HASH_PREFIX.length));
  }

  return bcrypt.compare(password, storedHash || "");
}

module.exports = { hashPassword, comparePassword };
