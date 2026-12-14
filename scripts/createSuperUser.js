const mongoose = require('mongoose');
const readline = require('readline');
const dotenv = require('dotenv');
const path = require('path');

// Load environment variables from server/.env
dotenv.config({ path: path.join(__dirname, '..', '.env') });

const User = require('../models/user');
const Tenant = require('../models/tenantModel');
const { getPasswordPolicyError } = require('../utils/passwordPolicy');
const TEMPORARY_PASSWORD_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const { createUniqueUsername } = require('../utils/username');
const { hashPassword } = require('../utils/passwordHash');

const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/chamasmart';

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

function question(query, defaultValue = '') {
  return new Promise((resolve) => {
    const prompt = defaultValue ? `${query} (${defaultValue}): ` : `${query}: `;
    rl.question(prompt, (answer) => {
      resolve(answer.trim() || defaultValue);
    });
  });
}

async function createSuperAdmin() {
  console.log('\n=============================================');
  console.log('   ChamaSmart - Create Super Admin User');
  console.log('=============================================\n');

  console.log(`Connecting to MongoDB at: ${MONGO_URI}...`);
  try {
    await mongoose.connect(MONGO_URI);
    console.log(' Connected to MongoDB successfully.\n');
  } catch (err) {
    console.error(' MongoDB connection failed:', err.message);
    console.log('\nPlease check that your MongoDB service is running, or set your');
    console.log('Atlas connection string in server/.env (e.g. MONGO_URI=mongodb+srv://...)');
    process.exit(1);
  }

  // Parse command line arguments if provided (--email, --password, etc.)
  const args = process.argv.slice(2);
  const getArg = (name) => {
    const index = args.indexOf(`--${name}`);
    return index !== -1 && args[index + 1] ? args[index + 1] : null;
  };

  const emailArg = getArg('email');
  const passwordArg = getArg('password');
  const firstNameArg = getArg('firstName');
  const lastNameArg = getArg('lastName');

  const email = emailArg || (await question('Enter Super Admin Email', 'maongaenoch@yahoo.com'));
  const password = passwordArg || (await question('Enter Super Admin Password'));
  const firstName = firstNameArg || (await question('First Name', 'Enoch'));
  const lastName = lastNameArg || (await question('Last Name', 'Mokua'));
  const phoneNumber = await question('Phone Number', '0722737989');

  if (!email) {
    console.error('❌ Email is required.');
    process.exit(1);
  }
  const passwordError = getPasswordPolicyError(password);
  if (passwordError) {
    console.error(`❌ ${passwordError}`);
    process.exit(1);
  }

  try {
    // 1. Ensure System Tenant exists
    let systemTenant = await Tenant.findOne({ tenantId: 'TN000' });
    if (!systemTenant) {
      systemTenant = new Tenant({
        name: 'System Administration',
        tenantId: 'TN000',
        currency: 'Kshs',
        status: 'active',
        theme: {
          primaryColor: '#1976d2',
          accentColor: '#dc004e',
          logo: '/logos/default.png',
        },
      });
      await systemTenant.save();
      console.log(' Created system tenant (TN000).');
    }

    // 2. Hash password
    const hashedPassword = await hashPassword(password);

    // 3. Find or create Super User
    let user = await User.findOne({ email: email.toLowerCase() });

    if (user) {
      user.userType = 'super';
      user.password = hashedPassword;
      user.mustChangePassword = true;
      user.temporaryPasswordExpiresAt = new Date(Date.now() + TEMPORARY_PASSWORD_TTL_MS);
      user.temporaryPasswordFailedAttempts = 0;
      user.temporaryPasswordLockedUntil = null;
      user.passwordChangeTemporaryHash = null;
      user.passwordChangeTokenHash = null;
      user.passwordChangeTokenExpiresAt = null;
      user.resetPasswordToken = null;
      user.resetPasswordExpires = null;
      user.tenantId = 'TN000';
      user.state = 'Active';
      user.firstName = firstName;
      user.lastName = lastName;
      if (!user.username) {
        user.username = await createUniqueUsername(firstName, lastName, User);
      }
      user.phoneNumber = phoneNumber;
      await user.save();
      console.log(`\n Successfully updated existing user "${email}" to Super Admin.`);
    } else {
      const username = await createUniqueUsername(firstName, lastName, User);
      user = new User({
        tenantId: 'TN000',
        firstName,
        lastName,
        username,
        email: email.toLowerCase(),
        phoneNumber,
        password: hashedPassword,
        mustChangePassword: true,
        temporaryPasswordExpiresAt: new Date(Date.now() + TEMPORARY_PASSWORD_TTL_MS),
        temporaryPasswordFailedAttempts: 0,
        temporaryPasswordLockedUntil: null,
        passwordChangeTemporaryHash: null,
        memberNumber: 'SUPER001',
        userType: 'super',
        state: 'Active',
        createdAt: new Date(),
      });
      await user.save();
      console.log(`\n Successfully created new Super Admin: "${email}".`);
    }

    console.log('---------------------------------------------');
    console.log(' Credentials:');
    console.log(`   Email:    ${email}`);
    console.log(`   Username: ${user.username}`);
    console.log('   Password: temporary password entered during setup (change it at first sign-in)');
    console.log(`   Role:     super`);
    console.log(`   TenantId: TN000`);
    console.log('---------------------------------------------');
    console.log('\nYou can now log in at http://localhost:3000/login or http://localhost:3002/login\n');

  } catch (err) {
    console.error('❌ Error creating super admin:', err);
  } finally {
    rl.close();
    await mongoose.disconnect();
    process.exit(0);
  }
}

createSuperAdmin();
