const mongoose = require("mongoose");

const mpesaTransactionSchema = new mongoose.Schema(
  {
    tenantId: { type: String, required: true, index: true },
    memberId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    memberNumber: { type: String, required: true, index: true },
    memberName: { type: String, default: "" },
    initiatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    initiatedByRole: { type: String, default: "user" },
    contributionType: { type: String, required: true },
    month: { type: String, required: true },
    year: { type: Number, required: true },
    amount: { type: Number, required: true, min: 1 },
    phoneNumber: { type: String, required: true },
    transactionType: { type: String, default: "CustomerBuyGoodsOnline" },
    businessShortCode: { type: String, required: true },
    partyB: { type: String, required: true },
    accountReference: { type: String, required: true },
    transactionDesc: { type: String, required: true },
    merchantRequestId: { type: String, default: null, index: true },
    checkoutRequestId: { type: String, default: null },
    mpesaReceiptNumber: { type: String, default: null },
    transactionDate: { type: String, default: null },
    status: {
      type: String,
      enum: ["initiating", "pending", "completed", "failed", "cancelled", "timeout"],
      default: "initiating",
      index: true,
    },
    resultCode: { type: Number, default: null },
    resultDesc: { type: String, default: "" },
    contributionPosted: { type: Boolean, default: false },
    contributionPostedAt: { type: Date, default: null },
    postingError: { type: String, default: null },
    rawCallback: { type: mongoose.Schema.Types.Mixed, default: null, select: false },
  },
  { timestamps: true }
);

mpesaTransactionSchema.index({ tenantId: 1, createdAt: -1 });
mpesaTransactionSchema.index({ tenantId: 1, memberNumber: 1, createdAt: -1 });
mpesaTransactionSchema.index(
  { checkoutRequestId: 1 },
  { unique: true, partialFilterExpression: { checkoutRequestId: { $type: "string" } } }
);
mpesaTransactionSchema.index(
  { mpesaReceiptNumber: 1 },
  { unique: true, partialFilterExpression: { mpesaReceiptNumber: { $type: "string" } } }
);

module.exports = mongoose.model("MpesaTransaction", mpesaTransactionSchema);
