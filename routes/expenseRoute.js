const express = require("express");
const router = express.Router();
const Expense = require("../models/expense");
const Tenant = require("../models/tenantModel");
const { ensureTenantDefaults } = require("../config/tenantTypes");
const { verifyToken, hasPermission } = require("../middleware/authMiddleware");

// POST /api/expense
router.post("/", verifyToken, async (req, res) => {
  try {
    if (!hasPermission(req.user, 'expenses:write')) {
      return res.status(403).json({ error: "Only admins and treasurers can record expenses." });
    }

    let { tenantId, expenseType, amount, date, beneficiary, description } = req.body;

    if (!tenantId || !expenseType || !amount || !date || !beneficiary) {
      return res.status(400).json({ error: "tenantId, expenseType, amount, date, and beneficiary are required." });
    }

    tenantId = tenantId.trim();

    if (req.user.userType !== "super" && req.user.tenantId !== tenantId) {
      return res.status(403).json({ error: "Access denied. Cannot record expenses for another tenant." });
    }

    const tenant = await Tenant.findOne({ tenantId });
    if (!tenant) return res.status(404).json({ error: "Tenant not found." });
    await ensureTenantDefaults(tenant, Tenant);
    if (!tenant.expenseTypes.some((type) => type.code === expenseType)) {
      return res.status(400).json({ error: "Invalid expense type for this tenant." });
    }

    const parsedAmount = parseFloat(amount);
    if (isNaN(parsedAmount) || parsedAmount <= 0) {
      return res.status(400).json({ error: "Amount must be a positive number." });
    }

    const parsedDate = new Date(date);
    if (isNaN(parsedDate.getTime())) {
      return res.status(400).json({ error: "Invalid date format." });
    }

    const expense = new Expense({
      tenantId,
      expenseType,
      amount: parsedAmount,
      date: parsedDate,
      beneficiary,
      description: description || "",
    });

    await expense.save();
    res.status(201).json({ message: "Expense saved successfully.", data: expense });

  } catch (error) {
    console.error("❌ Error saving expense:", error);
    res.status(500).json({ error: "Server error occurred." });
  }
});

// GET /api/expense
router.get("/", verifyToken, async (req, res) => {
  try {
    let { tenantId, year, month } = req.query;

    if (!tenantId) return res.status(400).json({ error: "Tenant ID is required." });

    tenantId = tenantId.trim();

    if (req.user.userType !== "super" && req.user.tenantId !== tenantId) {
      return res.status(403).json({ error: "Access denied. Cannot view expenses for another tenant." });
    }

    const query = { tenantId };

    // Filter by year/month if provided
    if (year || month) {
      const targetYear = parseInt(year || new Date().getFullYear(), 10);
      if (month) {
        const monthNum = parseInt(month, 10);
        if (!isNaN(monthNum) && monthNum >= 1 && monthNum <= 12) {
          const start = new Date(Date.UTC(targetYear, monthNum - 1, 1));
          const end = new Date(Date.UTC(targetYear, monthNum, 1));
          query.date = { $gte: start, $lt: end };
        }
      } else if (year) {
        const start = new Date(Date.UTC(targetYear, 0, 1));
        const end = new Date(Date.UTC(targetYear + 1, 0, 1));
        query.date = { $gte: start, $lt: end };
      }
    }

    const expenses = await Expense.find(query).sort({ date: -1 }).lean();
    res.status(200).json({ data: expenses });

  } catch (error) {
    console.error("❌ Error fetching expenses:", error);
    res.status(500).json({ error: "Server error occurred." });
  }
});

// PUT /api/expense/:id
router.put("/:id", verifyToken, async (req, res) => {
  try {
    if (!hasPermission(req.user, 'expenses:write')) {
      return res.status(403).json({ error: "Only admins and treasurers can edit expenses." });
    }

    const { id } = req.params;
    let { tenantId, expenseType, amount, date, beneficiary, description } = req.body;

    if (!tenantId) {
      return res.status(400).json({ error: "Tenant ID is required." });
    }

    tenantId = tenantId.trim();

    if (req.user.userType !== "super" && req.user.tenantId !== tenantId) {
      return res.status(403).json({ error: "Access denied." });
    }

    const tenant = await Tenant.findOne({ tenantId });
    if (!tenant) return res.status(404).json({ error: "Tenant not found." });
    await ensureTenantDefaults(tenant, Tenant);

    const expense = await Expense.findOne({ _id: id, tenantId });
    if (!expense) {
      return res.status(404).json({ error: "Expense not found for this tenant." });
    }

    if (
      expenseType &&
      expenseType !== expense.expenseType &&
      !tenant.expenseTypes.some((type) => type.code === expenseType)
    ) {
      return res.status(400).json({ error: "Invalid expense type for this tenant." });
    }

    // Update fields
    if (expenseType) expense.expenseType = expenseType;
    if (amount !== undefined) {
      const parsedAmount = parseFloat(amount);
      if (isNaN(parsedAmount) || parsedAmount <= 0) {
        return res.status(400).json({ error: "Amount must be a positive number." });
      }
      expense.amount = parsedAmount;
    }
    if (date) {
      const parsedDate = new Date(date);
      if (isNaN(parsedDate.getTime())) {
        return res.status(400).json({ error: "Invalid date format." });
      }
      expense.date = parsedDate;
    }
    if (beneficiary !== undefined) {
      const cleanBeneficiary = String(beneficiary).trim();
      if (!cleanBeneficiary) {
        return res.status(400).json({ error: "Beneficiary cannot be empty." });
      }
      expense.beneficiary = cleanBeneficiary;
    }
    if (description !== undefined) expense.description = String(description || "");

    await expense.save();
    res.status(200).json({ message: "Expense updated successfully.", data: expense });

  } catch (error) {
    console.error("❌ Error updating expense:", error);
    res.status(500).json({ error: "Server error occurred." });
  }
});

// DELETE /api/expense/:id
router.delete("/:id", verifyToken, async (req, res) => {
  try {
    if (!hasPermission(req.user, 'expenses:write')) {
      return res.status(403).json({ error: "Only admins and treasurers can delete expenses." });
    }

    const { id } = req.params;
    const tenantId = String(req.query.tenantId || req.body?.tenantId || req.user.tenantId || "").trim();
    if (!tenantId) {
      return res.status(400).json({ error: "Tenant ID is required." });
    }

    if (req.user.userType !== "super" && req.user.tenantId !== tenantId) {
      return res.status(403).json({ error: "Access denied." });
    }

    const deleted = await Expense.findOneAndDelete({ _id: id, tenantId });
    if (!deleted) {
      return res.status(404).json({ error: "Expense not found for this tenant." });
    }

    return res.status(200).json({ message: "Expense deleted successfully." });
  } catch (error) {
    console.error("❌ Error deleting expense:", error);
    return res.status(500).json({ error: "Server error occurred." });
  }
});

module.exports = router;
