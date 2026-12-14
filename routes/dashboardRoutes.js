const express = require("express");
const router = express.Router();

const Tenant = require("../models/tenantModel");
const User = require("../models/user");
const Contribution = require("../models/contributionModel");
const CaseContribution = require("../models/caseContribution");
const Expense = require("../models/expense");
const { verifyToken } = require("../middleware/authMiddleware");

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

// GET /api/dashboard/stats?tenantId=<Nano ID>
router.get("/stats", verifyToken, async (req, res) => {
  try {
    let { tenantId } = req.query;
    if (!tenantId) return res.status(400).json({ error: "tenantId is required" });

    tenantId = tenantId.trim();

    if (req.user.userType !== "admin" && req.user.userType !== "super") {
      return res.status(403).json({ error: "Only tenant managers can view dashboard statistics." });
    }

    // Confirm tenant exists
    const tenant = await Tenant.findOne({ $or: [{ tenantId }, { name: tenantId }] })
      .select("tenantId")
      .lean();
    if (!tenant) return res.status(404).json({ error: "Tenant not found" });

    const queryTenantId = tenant.tenantId;

    // Tenant access authorization
    if (req.user.userType !== "super" && req.user.tenantId !== queryTenantId) {
      return res.status(403).json({ error: "Access denied to tenant dashboard stats" });
    }

    const currentYear = new Date().getFullYear();

    // Run independent dashboard queries in parallel
    const [
      totalMembersCount,
      inactiveMembersCount,
      contributionAgg,
      yearlyContributionAgg,
      caseContributionAgg,
      yearlyCaseContributionAgg,
      expenseAgg,
      recentExpenses,
    ] = await Promise.all([
      User.countDocuments({ tenantId: queryTenantId }),
      User.countDocuments({
        tenantId: queryTenantId,
        state: { $regex: /^inactive|suspended$/i },
      }),
      Contribution.aggregate([
        { $match: { tenantId: queryTenantId } },
        { $unwind: "$contributions" },
        {
          $project: {
            monthlyAmounts: {
              $map: {
                input: { $objectToArray: { $ifNull: ["$contributions.monthly", {}] } },
                as: "item",
                in: { $toDouble: "$$item.v" },
              },
            },
          },
        },
        {
          $group: {
            _id: null,
            total: { $sum: { $sum: "$monthlyAmounts" } },
          },
        },
      ]),
      Contribution.aggregate([
        { $match: { tenantId: queryTenantId } },
        { $unwind: "$contributions" },
        { $match: { "contributions.year": currentYear } },
        {
          $project: {
            monthlyEntries: {
              $objectToArray: { $ifNull: ["$contributions.monthly", {}] },
            },
          },
        },
        { $unwind: "$monthlyEntries" },
        {
          $group: {
            _id: "$monthlyEntries.k",
            total: { $sum: { $toDouble: "$monthlyEntries.v" } },
          },
        },
      ]),
      CaseContribution.aggregate([
        { $match: { tenantId: queryTenantId } },
        { $group: { _id: null, total: { $sum: "$amount" } } },
      ]),
      CaseContribution.aggregate([
        {
          $match: {
            tenantId: queryTenantId,
            paidAt: {
              $gte: new Date(currentYear, 0, 1),
              $lt: new Date(currentYear + 1, 0, 1),
            },
          },
        },
        { $group: { _id: { $month: "$paidAt" }, total: { $sum: "$amount" } } },
      ]),
      Expense.aggregate([
        { $match: { tenantId: queryTenantId } },
        { $group: { _id: null, total: { $sum: "$amount" } } },
      ]),
      Expense.find({ tenantId: queryTenantId })
        .sort({ date: -1, createdAt: -1 })
        .limit(5)
        .select("expenseType amount date beneficiary description")
        .lean(),
    ]);

    const totalContributions = contributionAgg[0]?.total || 0;
    const totalCaseContributions = caseContributionAgg[0]?.total || 0;
    const totalCollections = totalContributions + totalCaseContributions;
    const totalExpenses = expenseAgg[0]?.total || 0;
    const activeMembers = Math.max(0, totalMembersCount - inactiveMembersCount);

    const monthTotalsMap = Object.fromEntries(
      yearlyContributionAgg.map((entry) => [entry._id, entry.total || 0])
    );
    const caseMonthTotalsMap = Object.fromEntries(
      yearlyCaseContributionAgg.map((entry) => [
        MONTHS[entry._id - 1],
        entry.total || 0,
      ])
    );
    const monthlyContributions = MONTHS.map((month) => ({
      month,
      shortMonth: month.slice(0, 3),
      amount: (monthTotalsMap[month] || 0) + (caseMonthTotalsMap[month] || 0),
    }));

    res.json({
      totalMembers: totalMembersCount,
      activeMembers,
      inactiveMembers: inactiveMembersCount,
      totalContributions,
      totalCaseContributions,
      totalCollections,
      totalExpenses,
      balance: totalCollections - totalExpenses,
      currentYear,
      monthlyContributions,
      recentExpenses,
    });
  } catch (err) {
    console.error("❌ Error fetching dashboard stats:", err);
    res.status(500).json({ error: "Failed to fetch dashboard stats" });
  }
});

router.get("/member-summary", verifyToken, async (req, res) => {
  if (!["user", "treasurer"].includes(req.user.userType)) {
    return res.status(403).json({ error: "Member summary is available to member accounts only." });
  }

  const tenantId = req.user.tenantId;
  if (!tenantId) {
    return res.status(400).json({ error: "Your account is not associated with a tenant." });
  }

  try {
    const [member, contributionAgg, caseContributionAgg, expenseAgg] = await Promise.all([
      User.findOne({ _id: req.user.id, tenantId })
        .select("firstName lastName spouseFirstName spouseLastName email phoneNumber memberNumber state")
        .lean(),
      Contribution.aggregate([
        { $match: { tenantId } },
        { $unwind: "$contributions" },
        {
          $project: {
            monthlyAmounts: {
              $map: {
                input: { $objectToArray: { $ifNull: ["$contributions.monthly", {}] } },
                as: "item",
                in: { $convert: { input: "$$item.v", to: "double", onError: 0, onNull: 0 } },
              },
            },
          },
        },
        {
          $group: {
            _id: null,
            total: { $sum: { $sum: "$monthlyAmounts" } },
          },
        },
      ]),
      CaseContribution.aggregate([
        { $match: { tenantId } },
        { $group: { _id: null, total: { $sum: "$amount" } } },
      ]),
      Expense.aggregate([
        { $match: { tenantId } },
        { $group: { _id: null, total: { $sum: "$amount" } } },
      ]),
    ]);

    if (!member) {
      return res.status(404).json({ error: "Member account not found." });
    }

    const totalRegularCollections = contributionAgg[0]?.total || 0;
    const totalCaseCollections = caseContributionAgg[0]?.total || 0;
    const totalCollections = totalRegularCollections + totalCaseCollections;
    const totalExpenses = expenseAgg[0]?.total || 0;

    return res.json({
      member,
      totalRegularCollections,
      totalCaseCollections,
      totalCollections,
      totalExpenses,
      balance: totalCollections - totalExpenses,
    });
  } catch (err) {
    console.error("Error fetching member summary:", err);
    return res.status(500).json({ error: "Unable to load group financial summary." });
  }
});

module.exports = router;
