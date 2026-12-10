const mongoose = require("mongoose");

const caseContributionSchema = new mongoose.Schema(
  {
    tenantId: { type: String, required: true },
    caseId: { type: mongoose.Schema.Types.ObjectId, ref: "Case", required: true },
    memberId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    memberNumber: { type: String, required: true },
    memberName: { type: String, required: true },
    amount: { type: Number, required: true, min: 0.01 },
    paidAt: { type: Date, required: true, default: Date.now },
    notes: { type: String, default: "" },
    recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true }
);

caseContributionSchema.index({ tenantId: 1, caseId: 1, paidAt: -1 });
caseContributionSchema.index({ tenantId: 1, memberId: 1, caseId: 1 });

module.exports = mongoose.model("CaseContribution", caseContributionSchema);
