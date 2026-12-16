const express = require("express");
const router = express.Router();

const User = require("../models/user");
const Contribution = require("../models/contributionModel");
const CaseContribution = require("../models/caseContribution");
const Expense = require("../models/expense");
const Tenant = require("../models/tenantModel");
const { verifyToken } = require("../middleware/authMiddleware");

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

function fmt(amount) {
  return Math.round(Number(amount) || 0).toLocaleString("en-US");
}

function getYearEntry(contributions, year) {
  return (contributions || []).find((e) => Number(e.year) === Number(year));
}

/**
 * GET /api/statements/whatsapp
 *
 * Query params:
 *   tenantId   - required
 *   type       - "group-monthly" | "group-summary" | "member" (default: "group-monthly")
 *   year       - 4-digit year (default: current year)
 *   month      - month name or number, required for type=group-monthly
 *   memberNumber - required for type=member
 *
 * Access:
 *   - admin, treasurer, super  → all types
 *   - user                     → type=member for their own memberNumber only
 *
 * Returns:
 *   { text: string, whatsappUrl: string }
 */
router.get("/whatsapp", verifyToken, async (req, res) => {
  try {
    let { tenantId, type = "group-monthly", year, month, memberNumber } = req.query;

    if (!tenantId) {
      return res.status(400).json({ error: "tenantId is required." });
    }

    tenantId = String(tenantId).trim();
    const userType = req.user.userType;
    const isFinancial = ["admin", "treasurer", "super"].includes(userType);

    // Tenant isolation
    if (userType !== "super" && req.user.tenantId !== tenantId) {
      return res.status(403).json({ error: "Access denied." });
    }

    // Members can only request their own statement
    if (!isFinancial) {
      if (type !== "member") {
        return res.status(403).json({ error: "Only admins and treasurers can generate group statements." });
      }
      // Force memberNumber to their own
      const self = await User.findOne({ _id: req.user.id, tenantId })
        .select("memberNumber")
        .lean();
      if (!self) return res.status(404).json({ error: "Member not found." });
      memberNumber = self.memberNumber;
    }

    const parsedYear = Number(year || new Date().getFullYear());
    if (!Number.isInteger(parsedYear) || parsedYear < 2000 || parsedYear > 2100) {
      return res.status(400).json({ error: "Invalid year." });
    }

    // Normalise month
    let normalizedMonth = null;
    if (month) {
      const monthInput = String(month).trim();
      const byNumber = Number(monthInput);
      if (!isNaN(byNumber) && byNumber >= 1 && byNumber <= 12) {
        normalizedMonth = MONTHS[byNumber - 1];
      } else {
        normalizedMonth =
          MONTHS.find((m) => m.toLowerCase() === monthInput.toLowerCase()) ||
          MONTHS.find((m) => m.slice(0, 3).toLowerCase() === monthInput.toLowerCase().slice(0, 3));
      }
      if (!normalizedMonth) {
        return res.status(400).json({ error: `Unrecognised month '${month}'.` });
      }
    }

    const tenant = await Tenant.findOne({ tenantId }).select("name currency").lean();
    if (!tenant) return res.status(404).json({ error: "Tenant not found." });

    const groupName = tenant.name || "Group";
    const currency = tenant.currency || "Kshs";

    let text = "";

    // ─────────────────────────────────────────────
    // TYPE: group-monthly  (contributions for a single month)
    // ─────────────────────────────────────────────
    if (type === "group-monthly") {
      if (!normalizedMonth) {
        return res.status(400).json({ error: "month is required for group-monthly statements." });
      }

      const docs = await Contribution.find(
        { tenantId, "contributions.year": parsedYear },
        { firstName: 1, lastName: 1, spouseFirstName: 1, spouseLastName: 1, memberNumber: 1, contributions: 1 }
      ).lean();

      const rows = [];
      let grandTotal = 0;

      docs.forEach((doc) => {
        const yearEntry = getYearEntry(doc.contributions, parsedYear);
        const amount = Number(yearEntry?.monthly?.[normalizedMonth]) || 0;
        if (amount > 0) {
          const name = [doc.firstName, doc.lastName].filter(Boolean).join(" ") ||
            [doc.spouseFirstName, doc.spouseLastName].filter(Boolean).join(" ") || "Member";
          rows.push({ memberNumber: doc.memberNumber, name, amount });
          grandTotal += amount;
        }
      });

      rows.sort((a, b) => a.name.localeCompare(b.name));

      const lines = rows.map(
        (r, i) => `${i + 1}. *${r.memberNumber}* · ${r.name.split("&")[0].trim()} · ${currency} ${fmt(r.amount)}`
      );

      text = [
        `*${groupName} — Contributions*`,
        `📅 ${normalizedMonth} ${parsedYear}`,
        "",
        rows.length > 0 ? lines.join("\n") : "_No contributions recorded for this month._",
        "",
        `*Total: ${currency} ${fmt(grandTotal)}*`,
        `Contributors: ${rows.length}`,
      ].join("\n");
    }

    // ─────────────────────────────────────────────
    // TYPE: group-summary  (financial snapshot for the year)
    // ─────────────────────────────────────────────
    else if (type === "group-summary") {
      const [contributionAgg, caseAgg, expenseAgg, memberCount] = await Promise.all([
        Contribution.aggregate([
          { $match: { tenantId } },
          { $unwind: "$contributions" },
          { $match: { "contributions.year": parsedYear } },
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
          { $group: { _id: null, total: { $sum: { $sum: "$monthlyAmounts" } } } },
        ]),
        CaseContribution.aggregate([
          {
            $match: {
              tenantId,
              paidAt: { $gte: new Date(parsedYear, 0, 1), $lt: new Date(parsedYear + 1, 0, 1) },
            },
          },
          { $group: { _id: null, total: { $sum: "$amount" } } },
        ]),
        Expense.aggregate([
          {
            $match: {
              tenantId,
              date: { $gte: new Date(parsedYear, 0, 1), $lt: new Date(parsedYear + 1, 0, 1) },
            },
          },
          { $group: { _id: null, total: { $sum: "$amount" } } },
        ]),
        User.countDocuments({ tenantId, state: "Active" }),
      ]);

      const totalContributions = (contributionAgg[0]?.total || 0) + (caseAgg[0]?.total || 0);
      const totalExpenses = expenseAgg[0]?.total || 0;
      const balance = totalContributions - totalExpenses;

      text = [
        `*${groupName} — Financial Summary ${parsedYear}*`,
        `📅 Generated: ${new Date().toLocaleDateString("en-KE", { day: "numeric", month: "short", year: "numeric" })}`,
        "",
        `👥 Active Members: ${memberCount}`,
        `💰 Total Collections: ${currency} ${fmt(totalContributions)}`,
        `💸 Total Expenses: ${currency} ${fmt(totalExpenses)}`,
        `📊 Net Balance: ${currency} ${fmt(balance)}`,
        "",
        balance >= 0
          ? `✅ The group has a healthy surplus of ${currency} ${fmt(balance)}.`
          : `⚠️ Expenses exceed collections by ${currency} ${fmt(Math.abs(balance))}.`,
      ].join("\n");
    }

    // ─────────────────────────────────────────────
    // TYPE: member  (individual contribution statement)
    // ─────────────────────────────────────────────
    else if (type === "member") {
      if (!memberNumber) {
        return res.status(400).json({ error: "memberNumber is required for member statements." });
      }

      const [member, contributionDoc] = await Promise.all([
        User.findOne({ tenantId, memberNumber })
          .select("firstName lastName spouseFirstName spouseLastName memberNumber email phoneNumber")
          .lean(),
        Contribution.findOne({ tenantId, memberNumber }).lean(),
      ]);

      if (!member) return res.status(404).json({ error: "Member not found." });

      const name = [member.firstName, member.lastName].filter(Boolean).join(" ") || "Member";
      const yearEntry = getYearEntry(contributionDoc?.contributions, parsedYear);
      const monthly = yearEntry?.monthly || {};

      const paidMonths = MONTHS.filter((m) => Number(monthly[m]) > 0);
      const yearTotal = paidMonths.reduce((sum, m) => sum + (Number(monthly[m]) || 0), 0);

      const lines = paidMonths.map(
        (m) => `  • ${m}: ${currency} ${fmt(monthly[m])}`
      );

      text = [
        `*${groupName} — Member Statement*`,
        `👤 ${name} (Member # ${memberNumber})`,
        `📅 Year: ${parsedYear}`,
        "",
        lines.length > 0 ? lines.join("\n") : "  _No contributions recorded for this year._",
        "",
        `*Total: ${currency} ${fmt(yearTotal)}*`,
        `Months contributed: ${paidMonths.length} of 12`,
      ].join("\n");
    } else {
      return res.status(400).json({ error: "type must be group-monthly, group-summary, or member." });
    }

    const whatsappUrl = `https://wa.me/?text=${encodeURIComponent(text)}`;
    return res.json({ text, whatsappUrl });
  } catch (err) {
    console.error("Statement error:", err);
    return res.status(500).json({ error: "Unable to generate statement." });
  }
});

module.exports = router;
