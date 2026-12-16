const express = require("express");
const mongoose = require("mongoose");
const Case = require("../models/caseModel");
const CaseContribution = require("../models/caseContribution");
const Counter = require("../models/counter");
const Tenant = require("../models/tenantModel");
const User = require("../models/user");
const { verifyToken, hasPermission } = require("../middleware/authMiddleware");
const { getMemberDisplayName } = require("../utils/memberName");

const router = express.Router();
const CASE_CATEGORIES = [ "sickness", "birthday", "custom"];
const STANDARD_CASE_CATEGORY_LABELS = ["sickness", "birthday"];

function canManageCases(req) {
  return hasPermission(req.user, 'cases:write');
}

function getTenantId(req, requestedTenantId) {
  if (req.user.userType === "super") return requestedTenantId || null;
  if (requestedTenantId && requestedTenantId !== req.user.tenantId) return null;
  return req.user.tenantId || null;
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

router.get("/", verifyToken, async (req, res) => {
  try {
    const tenantId = getTenantId(req, req.query.tenantId);
    if (!tenantId) {
      const forbidden =
        req.user.userType !== "super" &&
        req.query.tenantId &&
        req.query.tenantId !== req.user.tenantId;
      return res
        .status(forbidden ? 403 : 400)
        .json({ error: forbidden ? "Access denied to tenant cases." : "A valid tenant is required." });
    }

    const [tenant, cases] = await Promise.all([
      Tenant.findOne({ tenantId }).select("caseCategories").lean(),
      Case.find({ tenantId }).sort({ caseNumber: -1 }).lean(),
    ]);
    if (!tenant) return res.status(404).json({ error: "Tenant not found." });
    const caseIds = cases.map((item) => item._id);
    const [totals, memberTotals] = await Promise.all([
      CaseContribution.aggregate([
        { $match: { tenantId, caseId: { $in: caseIds } } },
        {
          $group: {
            _id: "$caseId",
            totalCollected: { $sum: "$amount" },
            members: { $addToSet: "$memberId" },
          },
        },
      ]),
      req.user.userType === "user"
        ? CaseContribution.aggregate([
            {
              $match: {
                tenantId,
                caseId: { $in: caseIds },
                memberId: new mongoose.Types.ObjectId(req.user.id),
              },
            },
            { $group: { _id: "$caseId", total: { $sum: "$amount" } } },
          ])
        : Promise.resolve([]),
    ]);

    const totalsByCase = new Map(
      totals.map((item) => [
        item._id.toString(),
        {
          totalCollected: item.totalCollected,
          contributorCount: item.members.length,
        },
      ])
    );
    const memberTotalsByCase = new Map(
      memberTotals.map((item) => [item._id.toString(), item.total])
    );

    return res.json({
      caseCategories: tenant.caseCategories || [],
      cases: cases.map((item) => {
        const total = totalsByCase.get(item._id.toString());
        return {
          ...item,
          totalCollected: total?.totalCollected || 0,
          contributorCount: total?.contributorCount || 0,
          myContribution: memberTotalsByCase.get(item._id.toString()) || 0,
        };
      }),
    });
  } catch (error) {
    console.error("Error fetching cases:", error);
    return res.status(500).json({ error: "Unable to fetch cases." });
  }
});

router.put("/categories", verifyToken, async (req, res) => {
  if (req.user.userType !== "admin") {
    return res.status(403).json({ error: "Only tenant admins can manage case categories." });
  }
  const categories = req.body?.categories;
  if (!Array.isArray(categories)) {
    return res.status(400).json({ error: "Categories must be provided as a list." });
  }

  const normalizedCategories = [];
  const seenCategories = new Set(STANDARD_CASE_CATEGORY_LABELS);
  for (const value of categories) {
    if (typeof value !== "string") {
      return res.status(400).json({ error: "Each category must be a text value." });
    }

    const category = value.trim();
    const normalized = category.toLocaleLowerCase();
    if (!category || category.length > 40) {
      return res.status(400).json({ error: "Custom categories must be between 1 and 40 characters." });
    }
    if (seenCategories.has(normalized)) {
      return res.status(400).json({ error: `Category "${category}" already exists.` });
    }
    if (normalizedCategories.length >= 30) {
      return res.status(400).json({ error: "A tenant can have up to 30 custom case categories." });
    }

    seenCategories.add(normalized);
    normalizedCategories.push(category);
  }

  try {
    const tenant = await Tenant.findOneAndUpdate(
      { tenantId: req.user.tenantId },
      { $set: { caseCategories: normalizedCategories } },
      { new: true, runValidators: true }
    ).select("caseCategories");
    if (!tenant) return res.status(404).json({ error: "Tenant not found." });
    return res.json({ caseCategories: tenant.caseCategories || [] });
  } catch (error) {
    console.error("Error updating case categories:", error);
    return res.status(500).json({ error: "Unable to update case categories." });
  }
});

router.get("/members", verifyToken, async (req, res) => {
  if (!canManageCases(req)) {
    return res.status(403).json({ error: "Only tenant admins, treasurers, and secretaries can select members." });
  }

  try {
    const search = String(req.query.search || "").trim();
    const query = { tenantId: req.user.tenantId, state: "Active" };
    if (search) {
      const matcher = new RegExp(escapeRegex(search), "i");
      query.$or = [
        { firstName: matcher },
        { lastName: matcher },
        { spouseFirstName: matcher },
        { spouseLastName: matcher },
        { memberNumber: matcher },
      ];
    }

    const members = await User.find(query)
      .select("firstName lastName spouseFirstName spouseLastName memberNumber")
      .sort({ firstName: 1, lastName: 1 })
      .limit(50)
      .lean();
    return res.json({
      members: members.map((member) => ({
        memberNumber: member.memberNumber,
        name: getMemberDisplayName(member),
      })),
    });
  } catch (error) {
    console.error("Error searching case members:", error);
    return res.status(500).json({ error: "Unable to search members." });
  }
});

router.post("/", verifyToken, async (req, res) => {
  if (!canManageCases(req)) {
    return res.status(403).json({ error: "Only tenant admins and treasurers can create cases." });
  }

  try {
    const beneficiaryName = String(req.body.beneficiaryName || "").trim();
    const category = String(req.body.category || "").trim().toLowerCase();
    const customCategory = String(req.body.customCategory || "").trim();
    const description = String(req.body.description || "").trim();
    const targetInput = req.body.targetAmount;
    const targetAmount =
      targetInput === "" || targetInput === null || targetInput === undefined
        ? null
        : Number(targetInput);

    if (!beneficiaryName) {
      return res.status(400).json({ error: "A beneficiary or case name is required." });
    }
    if (!CASE_CATEGORIES.includes(category)) {
      return res.status(400).json({ error: "Choose a valid case category." });
    }
    if (category === "custom" && !customCategory) {
      return res.status(400).json({ error: "Enter the custom case category." });
    }
    if (targetAmount !== null && (!Number.isFinite(targetAmount) || targetAmount < 0)) {
      return res.status(400).json({ error: "The case goal must be a non-negative amount." });
    }

    const tenantId = req.user.tenantId;
    if (category === "custom") {
      const tenant = await Tenant.findOne({ tenantId }).select("caseCategories").lean();
      if (!tenant) return res.status(404).json({ error: "Tenant not found." });
      const configuredCategories = (tenant?.caseCategories || []).map((item) => item.toLocaleLowerCase());
      if (!configuredCategories.includes(customCategory.toLocaleLowerCase())) {
        return res.status(400).json({ error: "Choose a configured case category." });
      }
    }
    const counter = await Counter.findOneAndUpdate(
      { tenantId, name: "caseNumber" },
      { $inc: { value: 1 } },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );
    const caseRecord = await Case.create({
      tenantId,
      caseNumber: counter.value,
      beneficiaryName,
      category,
      customCategory: category === "custom" ? customCategory : "",
      description,
      targetAmount,
      createdBy: req.user.id,
    });

    return res.status(201).json({ case: caseRecord });
  } catch (error) {
    console.error("Error creating case:", error);
    return res.status(500).json({ error: "Unable to create case." });
  }
});

router.get("/:caseId", verifyToken, async (req, res) => {
  try {
    const tenantId = getTenantId(req, req.query.tenantId);
    if (!tenantId) {
      const forbidden =
        req.user.userType !== "super" &&
        req.query.tenantId &&
        req.query.tenantId !== req.user.tenantId;
      return res
        .status(forbidden ? 403 : 400)
        .json({ error: forbidden ? "Access denied to tenant cases." : "A valid tenant is required." });
    }
    if (!mongoose.isValidObjectId(req.params.caseId)) {
      return res.status(400).json({ error: "Invalid case ID." });
    }

    const caseRecord = await Case.findOne({
      _id: req.params.caseId,
      tenantId,
    }).lean();
    if (!caseRecord) return res.status(404).json({ error: "Case not found." });
    const tenant = await Tenant.findOne({ tenantId }).select("caseCategories").lean();
    if (!tenant) return res.status(404).json({ error: "Tenant not found." });

    const [summary, payments] = await Promise.all([
      CaseContribution.aggregate([
        { $match: { tenantId, caseId: caseRecord._id } },
        {
          $group: {
            _id: null,
            totalCollected: { $sum: "$amount" },
            members: { $addToSet: "$memberId" },
          },
        },
      ]),
      CaseContribution.find({
        tenantId,
        caseId: caseRecord._id,
        ...(canManageCases(req)
          ? {}
          : { memberId: new mongoose.Types.ObjectId(req.user.id) }),
      })
        .select("memberNumber memberName amount paidAt notes")
        .sort({ paidAt: -1, createdAt: -1 })
        .lean(),
    ]);

    const ownTotal = canManageCases(req)
      ? 0
      : payments.reduce((sum, payment) => sum + payment.amount, 0);
    return res.json({
      case: caseRecord,
      caseCategories: tenant.caseCategories || [],
      totalCollected: summary[0]?.totalCollected || 0,
      contributorCount: summary[0]?.members.length || 0,
      myContribution: ownTotal,
      payments,
    });
  } catch (error) {
    console.error("Error fetching case details:", error);
    return res.status(500).json({ error: "Unable to fetch case details." });
  }
});

router.post("/:caseId/payments", verifyToken, async (req, res) => {
  if (!canManageCases(req)) {
    return res.status(403).json({ error: "Only tenant admins and treasurers can record payments." });
  }

  try {
    if (!mongoose.isValidObjectId(req.params.caseId)) {
      return res.status(400).json({ error: "Invalid case ID." });
    }

    const memberNumber = String(req.body.memberNumber || "").trim();
    const amount = Number(req.body.amount);
    const notes = String(req.body.notes || "").trim();
    const paidAt = req.body.paidAt ? new Date(req.body.paidAt) : new Date();
    if (!memberNumber) return res.status(400).json({ error: "Select a member." });
    if (!Number.isFinite(amount) || amount < 0.01) {
      return res.status(400).json({ error: "Payment amount must be at least 0.01." });
    }
    if (Number.isNaN(paidAt.getTime())) {
      return res.status(400).json({ error: "Enter a valid payment date." });
    }

    const tenantId = req.user.tenantId;
    const [caseRecord, member] = await Promise.all([
      Case.findOne({ _id: req.params.caseId, tenantId }),
      User.findOne({ tenantId, memberNumber, state: "Active" })
        .select("firstName lastName spouseFirstName spouseLastName memberNumber")
        .lean(),
    ]);
    if (!caseRecord) return res.status(404).json({ error: "Case not found." });
    if (caseRecord.status !== "Open") {
      return res.status(409).json({ error: "This case is closed and cannot receive payments." });
    }
    if (!member) return res.status(404).json({ error: "Active member not found." });

    const payment = await CaseContribution.create({
      tenantId,
      caseId: caseRecord._id,
      memberId: member._id,
      memberNumber: member.memberNumber,
      memberName: getMemberDisplayName(member),
      amount,
      paidAt,
      notes,
      recordedBy: req.user.id,
    });
    return res.status(201).json({ payment });
  } catch (error) {
    console.error("Error recording case payment:", error);
    return res.status(500).json({ error: "Unable to record case payment." });
  }
});

router.patch("/:caseId/payments/:paymentId", verifyToken, async (req, res) => {
  if (!canManageCases(req)) {
    return res.status(403).json({ error: "Only tenant admins and treasurers can edit payments." });
  }
  if (
    !mongoose.isValidObjectId(req.params.caseId) ||
    !mongoose.isValidObjectId(req.params.paymentId)
  ) {
    return res.status(400).json({ error: "Invalid case or payment ID." });
  }

  try {
    const tenantId = req.user.tenantId;
    const payment = await CaseContribution.findOne({
      _id: req.params.paymentId,
      caseId: req.params.caseId,
      tenantId,
    });
    if (!payment) {
      return res.status(404).json({ error: "Payment record not found." });
    }

    if (req.body.amount !== undefined) {
      const amount = Number(req.body.amount);
      if (!Number.isFinite(amount) || amount < 0.01) {
        return res.status(400).json({ error: "Payment amount must be at least 0.01." });
      }
      payment.amount = amount;
    }

    if (req.body.paidAt !== undefined) {
      const paidAt = new Date(req.body.paidAt);
      if (Number.isNaN(paidAt.getTime())) {
        return res.status(400).json({ error: "Enter a valid payment date." });
      }
      payment.paidAt = paidAt;
    }

    if (req.body.notes !== undefined) {
      payment.notes = String(req.body.notes || "").trim();
    }

    if (req.body.memberNumber !== undefined) {
      const memberNumber = String(req.body.memberNumber || "").trim();
      if (!memberNumber) {
        return res.status(400).json({ error: "Select a member." });
      }
      if (memberNumber !== payment.memberNumber) {
        const member = await User.findOne({ tenantId, memberNumber })
          .select("firstName lastName spouseFirstName spouseLastName memberNumber")
          .lean();
        if (!member) {
          return res.status(404).json({ error: "Member not found." });
        }
        payment.memberId = member._id;
        payment.memberNumber = member.memberNumber;
        payment.memberName = getMemberDisplayName(member);
      }
    }

    await payment.save();
    return res.json({ payment });
  } catch (error) {
    console.error("Error updating case payment:", error);
    return res.status(500).json({ error: "Unable to update case payment." });
  }
});

router.delete("/:caseId/payments/:paymentId", verifyToken, async (req, res) => {
  if (!canManageCases(req)) {
    return res.status(403).json({ error: "Only tenant admins and treasurers can delete payments." });
  }
  if (
    !mongoose.isValidObjectId(req.params.caseId) ||
    !mongoose.isValidObjectId(req.params.paymentId)
  ) {
    return res.status(400).json({ error: "Invalid case or payment ID." });
  }

  try {
    const deleted = await CaseContribution.findOneAndDelete({
      _id: req.params.paymentId,
      caseId: req.params.caseId,
      tenantId: req.user.tenantId,
    });
    if (!deleted) {
      return res.status(404).json({ error: "Payment record not found." });
    }
    return res.json({ message: "Payment deleted." });
  } catch (error) {
    console.error("Error deleting case payment:", error);
    return res.status(500).json({ error: "Unable to delete case payment." });
  }
});

router.patch("/:caseId", verifyToken, async (req, res) => {
  if (!canManageCases(req)) {
    return res.status(403).json({ error: "Only tenant admins and treasurers can update cases." });
  }
  if (!mongoose.isValidObjectId(req.params.caseId)) {
    return res.status(400).json({ error: "Invalid case ID." });
  }

  try {
    const editableFields = [
      "status",
      "beneficiaryName",
      "category",
      "customCategory",
      "description",
      "targetAmount",
    ];
    if (!editableFields.some((field) => Object.prototype.hasOwnProperty.call(req.body, field))) {
      return res.status(400).json({ error: "Provide at least one case field to update." });
    }

    const caseRecord = await Case.findOne({
      _id: req.params.caseId,
      tenantId: req.user.tenantId,
    });
    if (!caseRecord) return res.status(404).json({ error: "Case not found." });
    const tenant = await Tenant.findOne({ tenantId: req.user.tenantId })
      .select("caseCategories")
      .lean();
    if (!tenant) return res.status(404).json({ error: "Tenant not found." });

    if (Object.prototype.hasOwnProperty.call(req.body, "status")) {
      if (!["Open", "Closed"].includes(req.body.status)) {
        return res.status(400).json({ error: "Case status must be Open or Closed." });
      }
      caseRecord.status = req.body.status;
    }

    if (Object.prototype.hasOwnProperty.call(req.body, "beneficiaryName")) {
      const beneficiaryName = String(req.body.beneficiaryName || "").trim();
      if (!beneficiaryName) {
        return res.status(400).json({ error: "A beneficiary or case name is required." });
      }
      caseRecord.beneficiaryName = beneficiaryName;
    }

    if (
      Object.prototype.hasOwnProperty.call(req.body, "category") ||
      Object.prototype.hasOwnProperty.call(req.body, "customCategory")
    ) {
      const category = String(req.body.category || caseRecord.category).trim().toLowerCase();
      const customCategory = Object.prototype.hasOwnProperty.call(req.body, "customCategory")
        ? String(req.body.customCategory || "").trim()
        : caseRecord.customCategory;
      if (!CASE_CATEGORIES.includes(category)) {
        return res.status(400).json({ error: "Choose a valid case category." });
      }
      if (category === "custom" && !customCategory) {
        return res.status(400).json({ error: "Enter the custom case category." });
      }
      if (
        category === "custom" &&
        customCategory.toLocaleLowerCase() !== (caseRecord.customCategory || "").toLocaleLowerCase() &&
        !(tenant.caseCategories || []).some(
          (item) => item.toLocaleLowerCase() === customCategory.toLocaleLowerCase()
        )
      ) {
        return res.status(400).json({ error: "Choose a configured case category." });
      }
      caseRecord.category = category;
      caseRecord.customCategory = category === "custom" ? customCategory : "";
    }

    if (Object.prototype.hasOwnProperty.call(req.body, "description")) {
      caseRecord.description = String(req.body.description || "").trim();
    }

    if (Object.prototype.hasOwnProperty.call(req.body, "targetAmount")) {
      const targetInput = req.body.targetAmount;
      const targetAmount =
        targetInput === "" || targetInput === null || targetInput === undefined
          ? null
          : Number(targetInput);
      if (targetAmount !== null && (!Number.isFinite(targetAmount) || targetAmount < 0)) {
        return res.status(400).json({ error: "The case goal must be a non-negative amount." });
      }
      caseRecord.targetAmount = targetAmount;
    }

    await caseRecord.save();
    return res.json({ case: caseRecord });
  } catch (error) {
    console.error("Error updating case:", error);
    return res.status(500).json({ error: "Unable to update case." });
  }
});

module.exports = router;
