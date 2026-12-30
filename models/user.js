const mongoose = require('mongoose');

const userSchema = new mongoose.Schema({
  firstName: String,
  lastName: String,
  membershipType: {
    type: String,
    enum: ['individual', 'joint'],
    default: 'individual',
  },
  spouseFirstName: { type: String, default: '' },
  spouseLastName: { type: String, default: '' },
  tenantId: { type: String, required: true },
  email: { type: String, required: true },
  username: { type: String, lowercase: true, trim: true },
  phoneNumber: String,
  password: String,
  mustChangePassword: { type: Boolean, default: false },
  temporaryPasswordExpiresAt: { type: Date, default: null },
  temporaryPasswordFailedAttempts: { type: Number, default: 0, select: false },
  temporaryPasswordLockedUntil: { type: Date, default: null, select: false },
  passwordChangeTemporaryHash: { type: String, default: null },
  passwordChangeTokenHash: { type: String, default: null },
  passwordChangeTokenExpiresAt: { type: Date, default: null },
  memberNumber: { type: String, required: true },
  userType: {
    type: String,
    enum: ['user', 'admin', 'treasurer', 'secretary', 'super'],
    default: 'user',
  },
  permissions: {
    type: [String],
    default: [],
  },
  state: {
    type: String,
    enum: ['Active', 'Inactive'],
    default: 'Active',
  },
  resetPasswordToken: { type: String, default: null },
  resetPasswordExpires: { type: Date, default: null },
  tokenVersion: { type: Number, default: 0 },
  passwordChangedAt: { type: Date, default: null },
  recoveryCodes: {
    type: [
      {
        codeHash: { type: String, required: true },
        usedAt: { type: Date, default: null },
        createdAt: { type: Date, default: Date.now },
      },
    ],
    default: [],
    select: false,
  },
  recoveryCodeFailedAttempts: { type: Number, default: 0, select: false },
  recoveryCodeLockedUntil: { type: Date, default: null, select: false },
  createdAt: { type: Date, default: Date.now },
});

// Make memberNumber unique per tenant
userSchema.index({ tenantId: 1, memberNumber: 1 }, { unique: true });

// Also make email unique per tenant
userSchema.index({ tenantId: 1, email: 1 }, { unique: true });

// Speed up login, password reset, and member name lookups
userSchema.index({ email: 1 });
userSchema.index({ username: 1 }, { unique: true, sparse: true });
userSchema.index({ resetPasswordToken: 1 }, { sparse: true });
userSchema.index({ passwordChangeTokenHash: 1 }, { sparse: true });
userSchema.index({ tenantId: 1, firstName: 1 });

module.exports = mongoose.model('User', userSchema);

