const express = require("express");
const router = express.Router();
const User = require("../models/user");
const Contribution = require("../models/contributionModel");
const Tenant = require("../models/tenantModel");
const { ensureTenantDefaults } = require("../config/tenantTypes");
const { verifyToken } = require("../middleware/authMiddleware");

const VALID_MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December"
];

// Helper to normalize month names (e.g., "jan", "january", "January" -> "January")
function normalizeMonth(monthStr) {
  if (!monthStr) return null;
  const cleaned = monthStr.toString().trim().toLowerCase();
  return VALID_MONTHS.find(
    m => m.toLowerCase() === cleaned || m.toLowerCase().startsWith(cleaned.slice(0, 3))
  ) || null;
}

// POST /api/contributions
router.post("/", verifyToken, async (req, res) => {
  try {
    let { tenantId, memberNumber, amount, month, year, mode, contributionType } = req.body;

    if (!tenantId || !memberNumber || !amount || !month || !year) {
      return res.status(400).json({ error: "All fields are required." });
    }

    // Normalize Nano IDs and types
    tenantId = tenantId.trim();
    memberNumber = memberNumber.toString().trim();
    amount = parseFloat(amount);
    year = parseInt(year, 10);

    if (isNaN(amount) || amount <= 0) {
      return res.status(400).json({ error: "Amount must be a positive number." });
    }

    if (isNaN(year) || year < 2000 || year > 2100) {
      return res.status(400).json({ error: "Year must be a valid 4-digit year." });
    }

    const normalizedMonth = normalizeMonth(month);
    if (!normalizedMonth) {
      return res.status(400).json({ error: `Invalid month '${month}'. Must be a valid month name.` });
    }

    // Tenant isolation check
    if (req.user.userType !== "super" && req.user.tenantId !== tenantId) {
      return res.status(403).json({ error: "Access denied. Cannot record contributions for another tenant." });
    }

    const tenant = await Tenant.findOne({ tenantId });
    if (!tenant) return res.status(404).json({ error: "Tenant not found." });
    await ensureTenantDefaults(tenant, Tenant);
    contributionType = contributionType || tenant.contributionTypes[0];
    if (!tenant.contributionTypes.includes(contributionType)) {
      return res.status(400).json({ error: "Invalid contribution type for this tenant." });
    }

    // 1️⃣ Find the member
    const user = await User.findOne({ tenantId, memberNumber })
      .select("firstName lastName spouseFirstName spouseLastName")
      .lean();
    if (!user) return res.status(404).json({ error: "Member not found in this tenant." });

    const { firstName, lastName, spouseFirstName, spouseLastName } = user;

    // 2️⃣ Find or create contribution document
    let contributionDoc = await Contribution.findOne({ tenantId, memberNumber });

    if (!contributionDoc) {
      // New contribution record
      contributionDoc = new Contribution({
        tenantId,
        memberNumber,
        firstName,
        lastName,
        spouseFirstName,
        spouseLastName,
        contributions: [
          {
            year,
            monthly: { [normalizedMonth]: amount },
            byType: [{ type: contributionType, monthly: { [normalizedMonth]: amount } }],
          }
        ]
      });
    } else {
      // Existing record: update or add year
      let yearEntry = contributionDoc.contributions.find(c => c.year === year);
      if (yearEntry) {
        if (!yearEntry.monthly) yearEntry.monthly = {};
        const currentAmount = Number(yearEntry.monthly[normalizedMonth]) || 0;
        if (!yearEntry.byType) yearEntry.byType = [];
        let typeEntry = yearEntry.byType.find((entry) => entry.type === contributionType);
        if (!typeEntry) {
          typeEntry = { type: contributionType, monthly: {} };
          yearEntry.byType.push(typeEntry);
        }
        if (!typeEntry.monthly) typeEntry.monthly = {};
        const currentTypeAmount = Number(typeEntry.monthly[normalizedMonth]) || 0;
        const nextTypeAmount = mode === "set" ? amount : currentTypeAmount + amount;
        yearEntry.monthly[normalizedMonth] = currentAmount + nextTypeAmount - currentTypeAmount;
        typeEntry.monthly[normalizedMonth] = nextTypeAmount;
      } else {
        contributionDoc.contributions.push({
          year,
          monthly: { [normalizedMonth]: amount },
          byType: [{ type: contributionType, monthly: { [normalizedMonth]: amount } }],
        });
      }
    }

    contributionDoc.firstName = firstName;
    contributionDoc.lastName = lastName;
    contributionDoc.spouseFirstName = spouseFirstName || "";
    contributionDoc.spouseLastName = spouseLastName || "";
    await contributionDoc.save();
    res.status(201).json({ message: "Contribution saved successfully." });

  } catch (error) {
    console.error("❌ Error processing contribution:", error);
    res.status(500).json({ error: "Server error occurred." });
  }
});

// GET /api/contributions
router.get("/", verifyToken, async (req, res) => {
  try {
    let { tenantId, memberNumber, year, month } = req.query;

    if (!tenantId) return res.status(400).json({ error: "Tenant ID is required." });

    tenantId = tenantId.trim();
    memberNumber = memberNumber?.toString().trim();
    const parsedYear = parseInt(year || new Date().getFullYear(), 10);
    const normalizedMonth = month ? normalizeMonth(month) : null;

    // Tenant isolation check
    if (req.user.userType !== "super" && req.user.tenantId !== tenantId) {
      return res.status(403).json({ error: "Access denied. Cannot view contributions for another tenant." });
    }

    const isMemberAccount = ["user", "treasurer"].includes(req.user.userType);
    if (isMemberAccount) {
      const member = await User.findOne({ _id: req.user.id, tenantId })
        .select("memberNumber")
        .lean();
      if (!member) return res.status(404).json({ error: "Member account not found." });
      if (memberNumber && memberNumber !== member.memberNumber) {
        return res.status(403).json({ error: "Members can only view their own contributions." });
      }
      memberNumber = member.memberNumber;
    }

    const baseQuery = { tenantId };

    // CASE 1: Specific member + month
    if (memberNumber && normalizedMonth) {
      const result = await Contribution.findOne(
        { ...baseQuery, memberNumber, "contributions.year": parsedYear },
        { firstName: 1, lastName: 1, spouseFirstName: 1, spouseLastName: 1, tenantId: 1, memberNumber: 1, contributions: 1 }
      ).lean();
      if (!result) {
        if (isMemberAccount) {
          return res.status(200).json({ data: null });
        }
        return res.status(404).json({ error: "No contribution found." });
      }

      const yearData = result.contributions.find(c => c.year === parsedYear);
      const amount = yearData?.monthly?.[normalizedMonth] || 0;
      return res.status(200).json({
        data: { ...result, amount, typeAmounts: yearData?.byType || [] },
      });
    }

    // CASE 2: All members for given year + month
    if (normalizedMonth && !memberNumber) {
      const results = await Contribution.find(
        { ...baseQuery, "contributions.year": parsedYear },
        { firstName: 1, lastName: 1, spouseFirstName: 1, spouseLastName: 1, tenantId: 1, memberNumber: 1, contributions: 1 }
      ).lean();

      const data = results.map(doc => {
        const yearData = doc.contributions.find(c => c.year === parsedYear);
        return {
          ...doc,
          amount: yearData?.monthly?.[normalizedMonth] || 0,
          typeAmounts: yearData?.byType || [],
        };
      }).filter(d => d.amount > 0);

      return res.status(200).json({ data });
    }

    // CASE 3: All months in a year for a member
    if (memberNumber && !normalizedMonth) {
      const result = await Contribution.findOne(
        { ...baseQuery, memberNumber, "contributions.year": parsedYear },
        { firstName: 1, lastName: 1, spouseFirstName: 1, spouseLastName: 1, tenantId: 1, memberNumber: 1, contributions: 1 }
      ).lean();
      if (!result) {
        if (isMemberAccount) {
          return res.status(200).json({ data: null });
        }
        return res.status(404).json({ error: "No contribution found." });
      }

      const yearData = result.contributions.find(c => c.year === parsedYear);
      return res.status(200).json({
        data: {
          ...result,
          monthly: yearData?.monthly || {},
          typeAmounts: yearData?.byType || [],
          contributions: yearData ? [yearData] : [],
        },
      });
    }

    // CASE 4: All members for given year (all months)
    const results = await Contribution.find(
      { ...baseQuery, "contributions.year": parsedYear },
      { firstName: 1, lastName: 1, spouseFirstName: 1, spouseLastName: 1, tenantId: 1, memberNumber: 1, contributions: 1 }
    ).lean();

    const data = results.map(doc => {
      const yearData = doc.contributions.find(c => c.year === parsedYear);
      return {
        ...doc,
        monthly: yearData?.monthly || {},
        typeAmounts: yearData?.byType || [],
      };
    });

    return res.status(200).json({ data });

  } catch (error) {
    console.error("❌ Error fetching contributions:", error);
    res.status(500).json({ error: "Server error occurred." });
  }
});

module.exports = router;
