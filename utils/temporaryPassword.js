const crypto = require("crypto");

const PASSWORD_CHARACTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function generateTemporaryPassword(length = 12) {
  return Array.from({ length }, () =>
    PASSWORD_CHARACTERS[crypto.randomInt(PASSWORD_CHARACTERS.length)]
  ).join("");
}

module.exports = { generateTemporaryPassword };
