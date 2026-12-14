const mongoose = require('mongoose');
const readline = require('readline');
const dotenv = require('dotenv');
const path = require('path');

dotenv.config({ path: path.join(__dirname, '..', '.env') });

const User = require('../models/user');
const { getPasswordPolicyError } = require('../utils/passwordPolicy');
const { hashPassword } = require('../utils/passwordHash');
const TEMPORARY_PASSWORD_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/chamasmart';

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getArg(name) {
  const args = process.argv.slice(2);
  const index = args.indexOf(`--${name}`);
  return index !== -1 && args[index + 1] ? args[index + 1] : null;
}

function ask(rl, query) {
  return new Promise((resolve) => {
    rl.question(`${query}: `, (answer) => resolve(answer.trim()));
  });
}

async function resetUserPassword() {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    const email = getArg('email') || (await ask(rl, 'User Email'));
    const memberNumberArg = getArg('memberNumber');
    const tenantIdArg = getArg('tenantId');
    let newPassword = getArg('password');

    if (!email || !email.includes('@')) {
      console.error('❌ A valid email is required.');
      process.exitCode = 1;
      return;
    }

    if (!newPassword) {
      newPassword = await ask(rl, 'New Temporary Password (12+ characters, upper/lowercase, number, symbol)');
    }

    const passwordError = getPasswordPolicyError(newPassword);
    if (passwordError) {
      console.error(`❌ ${passwordError}`);
      process.exitCode = 1;
      return;
    }

    await mongoose.connect(MONGO_URI);

    const query = {
      email: { $regex: new RegExp(`^${escapeRegex(email.trim())}$`, 'i') },
    };
    if (memberNumberArg) {
      query.memberNumber = {
        $regex: new RegExp(`^${escapeRegex(memberNumberArg.trim())}$`, 'i'),
      };
    }
    if (tenantIdArg) {
      query.tenantId = {
        $regex: new RegExp(`^${escapeRegex(tenantIdArg.trim())}$`, 'i'),
      };
    }

    const matches = await User.find(query);
    if (matches.length === 0) {
      console.error('❌ No matching user found.');
      process.exitCode = 1;
      return;
    }

    if (matches.length > 1) {
      console.error('❌ Multiple accounts found for that email. Re-run with --memberNumber or --tenantId:');
      matches.forEach((u) =>
        console.log(`   - tenantId=${u.tenantId}, memberNumber=${u.memberNumber}, userType=${u.userType}`)
      );
      process.exitCode = 1;
      return;
    }

    const user = matches[0];
    user.password = await hashPassword(newPassword);
    user.mustChangePassword = true;
    user.temporaryPasswordExpiresAt = new Date(Date.now() + TEMPORARY_PASSWORD_TTL_MS);
    user.temporaryPasswordFailedAttempts = 0;
    user.temporaryPasswordLockedUntil = null;
    user.passwordChangeTemporaryHash = null;
    user.passwordChangeTokenHash = null;
    user.passwordChangeTokenExpiresAt = null;
    user.resetPasswordToken = null;
    user.resetPasswordExpires = null;
    await user.save();

    console.log(`✅ Temporary password set for ${user.email} (tenant: ${user.tenantId}, member: ${user.memberNumber}).`);
  } catch (err) {
    console.error('❌ Failed to reset password:', err.message);
    process.exitCode = 1;
  } finally {
    rl.close();
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
  }
}

resetUserPassword();
