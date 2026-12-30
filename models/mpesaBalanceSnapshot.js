const mongoose = require("mongoose");

const balanceEntrySchema = new mongoose.Schema(
  {
    accountName: { type: String, required: true },
    currency: { type: String, default: "KES" },
    availableBalance: { type: Number, default: 0 },
    totalBalance: { type: Number, default: 0 },
  },
  { _id: false }
);

const mpesaBalanceSnapshotSchema = new mongoose.Schema(
  {
    source: {
      type: String,
      enum: ["account_balance_api", "c2b_confirmation"],
      required: true,
    },
    shortCode: { type: String, default: "" },
    status: {
      type: String,
      enum: ["pending", "completed", "failed", "timeout"],
      default: "pending",
      index: true,
    },
    conversationId: { type: String, default: null, index: true },
    originatorConversationId: { type: String, default: null },
    balances: { type: [balanceEntrySchema], default: [] },
    rawBalanceText: { type: String, default: "" },
    resultCode: { type: Number, default: null },
    resultDesc: { type: String, default: "" },
    requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    recordedAt: { type: Date, default: Date.now, index: true },
  },
  { timestamps: true }
);

mpesaBalanceSnapshotSchema.index({ status: 1, recordedAt: -1 });

module.exports = mongoose.model("MpesaBalanceSnapshot", mpesaBalanceSnapshotSchema);
