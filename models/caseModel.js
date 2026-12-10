const mongoose = require("mongoose");

const caseSchema = new mongoose.Schema(
  {
    tenantId: { type: String, required: true },
    caseNumber: { type: Number, required: true },
    beneficiaryName: { type: String, required: true, trim: true },
    category: { type: String, required: true },
    customCategory: { type: String, default: "" },
    description: { type: String, default: "" },
    targetAmount: { type: Number, min: 0, default: null },
    status: { type: String, enum: ["Open", "Closed"], default: "Open" },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true }
);

caseSchema.index({ tenantId: 1, caseNumber: 1 }, { unique: true });

module.exports = mongoose.model("Case", caseSchema);
