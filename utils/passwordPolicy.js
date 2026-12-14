const MIN_PASSWORD_LENGTH = 8;

function getPasswordPolicyError(password) {
  if (typeof password !== 'string') {
    return 'Password is required.';
  }

  if (password.length < MIN_PASSWORD_LENGTH) {
    return 'Password must be at least 8 characters.';
  }

  if (!/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/\d/.test(password) || !/[^A-Za-z0-9\s]/.test(password)) {
    return 'Password must include uppercase and lowercase letters, a number, and a symbol.';
  }

  return null;
}

module.exports = { getPasswordPolicyError };
