const mongoose = require("mongoose");

const tenantSchema = new mongoose.Schema({
  name: { type: String, required: true, unique: true },
  tenantId: { type: String, required: true, unique: true },
  slug: { type: String, unique: true, sparse: true },
  type: {
    type: String,
    enum: ["savings_chama", "merry_go_round", "welfare_group", "investment_group"],
    default: "savings_chama",
  },
  contributionTypes: [{ type: String }],
  expenseTypes: [{ code: String, label: String }],
  caseCategories: { type: [String], default: [] },
  theme: {
    primaryColor: { type: String, default: "#616161" },
    accentColor: { type: String, default: "#666666" },
    logo: { type: String, default: "/logos/default.png" },
  },
  currency: { type: String, default: "Kshs" },
  status: { 
    type: String, 
    enum: ["active", "inactive"], 
    default: "active" 
  },
}, { timestamps: true });

module.exports = mongoose.model("Tenant", tenantSchema);
