const mongoose = require("mongoose");

const mpesaC2bPaymentSchema = new mongoose.Schema(
  {
    tenantId: { type: String, default: null, index: true },
    transId: { type: String, required: true, unique: true, trim: true },
    transType: { type: String, default: "Buy Goods" },
    transTime: { type: String, default: null },
    paidAt: { type: Date, default: Date.now, index: true },
    amount: { type: Number, required: true, min: 0.01 },
    businessShortCode: { type: String, default: "" },
    billRefNumber: { type: String, default: "" },
    invoiceNumber: { type: String, default: "" },
    orgAccountBalance: { type: String, default: "" },
    msisdn: { type: String, default: "" },
    firstName: { type: String, default: "" },
    middleName: { type: String, default: "" },
    lastName: { type: String, default: "" },
    payerName: { type: String, default: "" },
    status: {
      type: String,
      enum: ["unmatched", "matched", "ignored"],
      default: "unmatched",
      index: true,
    },
    isRead: { type: Boolean, default: false, index: true },
    matchedMemberId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    matchedMemberNumber: { type: String, default: "" },
    matchedMemberName: { type: String, default: "" },
    matchedContributionType: { type: String, default: "" },
    matchedMonth: { type: String, default: "" },
    matchedYear: { type: Number, default: null },
    matchedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    matchedAt: { type: Date, default: null },
    contributionPosted: { type: Boolean, default: false },
    postingError: { type: String, default: null },
    rawPayload: { type: mongoose.Schema.Types.Mixed, default: null, select: false },
  },
  { timestamps: true }
);

mpesaC2bPaymentSchema.index({ tenantId: 1, status: 1, paidAt: -1 });
mpesaC2bPaymentSchema.index({ paidAt: -1 });

module.exports = mongoose.model("MpesaC2bPayment", mpesaC2bPaymentSchema);
