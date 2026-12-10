const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_BYTES = 72;

function getPasswordPolicyError(password) {
  if (typeof password !== 'string') {
    return 'Password is required.';
  }

  if (password.length < MIN_PASSWORD_LENGTH || Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) {
    return 'Password must be 12 to 72 UTF-8 bytes long.';
  }

  if (!/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/\d/.test(password) || !/[^A-Za-z0-9\s]/.test(password)) {
    return 'Password must include uppercase and lowercase letters, a number, and a symbol.';
  }

  return null;
}

module.exports = { getPasswordPolicyError };
