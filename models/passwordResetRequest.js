const mongoose = require('mongoose');

const passwordResetRequestSchema = new mongoose.Schema({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true,
  },
  tenantId: {
    type: String,
    required: true,
    index: true,
  },
  userType: {
    type: String,
    enum: ['user', 'admin', 'treasurer', 'secretary', 'super'],
    required: true,
  },
  email: { type: String, required: true },
  username: { type: String, default: '' },
  memberNumber: { type: String, default: '' },
  memberName: { type: String, default: '' },
  phoneNumber: { type: String, default: '' },
  reason: { type: String, default: '', maxlength: 300, trim: true },
  status: {
    type: String,
    enum: ['pending', 'approved', 'rejected', 'completed', 'expired', 'cancelled'],
    default: 'pending',
    index: true,
  },
  requestedAt: { type: Date, default: Date.now },
  requestIpHash: { type: String, default: null },
  expiresAt: { type: Date, required: true },
  reviewedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null,
  },
  reviewedByName: { type: String, default: '' },
  reviewedAt: { type: Date, default: null },
  reviewNote: { type: String, default: '', maxlength: 300, trim: true },
  approvalMethod: {
    type: String,
    enum: ['reset_link', 'temporary_password', null],
    default: null,
  },
  completedAt: { type: Date, default: null },
});

passwordResetRequestSchema.index({ tenantId: 1, status: 1, requestedAt: -1 });
passwordResetRequestSchema.index({ userId: 1, status: 1 });
passwordResetRequestSchema.index({ status: 1, expiresAt: 1 });

module.exports = mongoose.model('PasswordResetRequest', passwordResetRequestSchema);
