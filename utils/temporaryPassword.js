const crypto = require("crypto");

const PASSWORD_CHARACTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function generateTemporaryPassword() {
  return Array.from({ length: 6 }, () =>
    PASSWORD_CHARACTERS[crypto.randomInt(PASSWORD_CHARACTERS.length)]
  ).join("");
}

module.exports = { generateTemporaryPassword };
