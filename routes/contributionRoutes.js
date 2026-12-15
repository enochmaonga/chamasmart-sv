
const express = require("express");
const router = express.Router();

const User = require("../models/user");
const Contribution = require("../models/contributionModel");
const Tenant = require("../models/tenantModel");

const { ensureTenantDefaults } = require("../config/tenantTypes");
const { verifyToken } = require("../middleware/authMiddleware");

const VALID_MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const MONTH_ABBREVIATIONS = {
  jan: "January",
  feb: "February",
  mar: "March",
  apr: "April",
  may: "May",
  jun: "June",
  jul: "July",
  aug: "August",
  sep: "September",
  oct: "October",
  nov: "November",
  dec: "December",
};

// --------------------------------------------------
// HELPER FUNCTIONS
// --------------------------------------------------

function normalizeMonth(month) {
  if (!month) return null;

  const cleaned = String(month).trim().toLowerCase();

  const fullMonth = VALID_MONTHS.find(
    (item) => item.toLowerCase() === cleaned
  );

  if (fullMonth) return fullMonth;

  return MONTH_ABBREVIATIONS[cleaned] || null;
}

function normalizeType(type) {
  return String(type || "").trim().toLowerCase();
}

function createMonthlyMap(initialAmount = 0) {
  return Object.fromEntries(
    VALID_MONTHS.map((month) => [month, initialAmount])
  );
}

function getNumericAmount(value) {
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : 0;
}

function getYearEntry(contributions, year) {
  return contributions.find(
    (entry) => Number(entry.year) === Number(year)
  );
}

function findTypeEntry(byType, contributionType) {
  const normalizedType = normalizeType(contributionType);

  return byType.find(
    (entry) => normalizeType(entry.type) === normalizedType
  );
}

function getContributionTypes(tenant) {
  return Array.isArray(tenant.contributionTypes)
    ? tenant.contributionTypes
    : [];
}

// --------------------------------------------------
// POST /api/contributions
// RECORD OR UPDATE A CONTRIBUTION
// --------------------------------------------------

router.post("/", verifyToken, async (req, res) => {
  try {
    let {
      tenantId,
      memberNumber,
      amount,
      month,
      year,
      mode,
      contributionType,
    } = req.body;

    // 1. BASIC VALIDATION

    if (
      !tenantId ||
      !memberNumber ||
      amount === undefined ||
      amount === null ||
      amount === "" ||
      !month ||
      !year
    ) {
      return res.status(400).json({
        error: "Tenant, member, amount, month and year are required.",
      });
    }

    tenantId = String(tenantId).trim();
    memberNumber = String(memberNumber).trim();

    const parsedAmount = Number(amount);
    year = Number(year);

    if (mode && !["add", "set"].includes(mode)) {
      return res.status(400).json({
        error: "Invalid contribution mode. Use 'add' or 'set'.",
      });
    }

    // Default operation is ADD.
    const operationMode = mode || "add";

    if (
      !Number.isFinite(parsedAmount) ||
      (operationMode === "set" ? parsedAmount < 0 : parsedAmount <= 0)
    ) {
      return res.status(400).json({
        error:
          operationMode === "set"
            ? "Amount must be zero or a positive number."
            : "Amount must be a positive number.",
      });
    }
    amount = parsedAmount;

    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      return res.status(400).json({
        error: "Year must be a valid 4-digit year.",
      });
    }

    const normalizedMonth = normalizeMonth(month);
    if (!normalizedMonth) {
      return res.status(400).json({
        error: `Invalid month '${month}'.`,
      });
    }

    // 2. TENANT ISOLATION

    if (
      req.user.userType !== "super" &&
      req.user.tenantId !== tenantId
    ) {
      return res.status(403).json({
        error: "Access denied. Cannot record contributions for another tenant.",
      });
    }

    // 3. FIND TENANT AND VALIDATE CONTRIBUTION TYPE

    const tenant = await Tenant.findOne({ tenantId });

    if (!tenant) {
      return res.status(404).json({
        error: "Tenant not found.",
      });
    }

    await ensureTenantDefaults(tenant, Tenant);

    const availableTypes = getContributionTypes(tenant);

    if (!availableTypes.length) {
      return res.status(400).json({
        error: "No contribution types are configured for this tenant.",
      });
    }

    const requestedType =
      String(contributionType || availableTypes[0]).trim();

    // Match case-insensitively, but use the tenant's canonical value.
    const canonicalType = availableTypes.find(
      (type) => normalizeType(type) === normalizeType(requestedType)
    );

    if (!canonicalType) {
      return res.status(400).json({
        error: "Invalid contribution type for this tenant.",
        requestedType,
        availableTypes,
      });
    }

    contributionType = canonicalType;

    // 4. FIND MEMBER

    const user = await User.findOne({
      tenantId,
      memberNumber,
    })
      .select(
        "firstName lastName spouseFirstName spouseLastName"
      )
      .lean();

    if (!user) {
      return res.status(404).json({
        error: "Member not found in this tenant.",
      });
    }

    const {
      firstName,
      lastName,
      spouseFirstName,
      spouseLastName,
    } = user;

    // 5. FIND OR CREATE CONTRIBUTION DOCUMENT

    let contributionDoc = await Contribution.findOne({
      tenantId,
      memberNumber,
    });

    // --------------------------------------------------
    // CASE A: NEW MEMBER CONTRIBUTION DOCUMENT
    // --------------------------------------------------

    if (!contributionDoc) {
      const monthly = createMonthlyMap();

      monthly[normalizedMonth] = amount;

      const typeMonthly = createMonthlyMap();

      typeMonthly[normalizedMonth] = amount;

      contributionDoc = new Contribution({
        tenantId,
        memberNumber,
        firstName,
        lastName,
        spouseFirstName: spouseFirstName || "",
        spouseLastName: spouseLastName || "",

        contributions: [
          {
            year,
            monthly,
            byType: [
              {
                type: contributionType,
                monthly: typeMonthly,
              },
            ],
          },
        ],
      });
    } else {
      // --------------------------------------------------
      // CASE B: EXISTING MEMBER DOCUMENT
      // --------------------------------------------------

      if (!Array.isArray(contributionDoc.contributions)) {
        contributionDoc.contributions = [];
      }

      let yearEntry = getYearEntry(
        contributionDoc.contributions,
        year
      );

      // --------------------------------------------------
      // CASE B1: EXISTING YEAR
      // --------------------------------------------------

      if (yearEntry) {
        if (!yearEntry.monthly) {
          yearEntry.monthly = createMonthlyMap();
        }

        if (!Array.isArray(yearEntry.byType)) {
          yearEntry.byType = [];
        }

        // Ensure canonical type names for the matched entry.
        let typeEntry = findTypeEntry(
          yearEntry.byType,
          contributionType
        );

        // Create type entry when it does not exist, then re-read the Mongoose subdocument reference.
        if (!typeEntry) {
          yearEntry.byType.push({
            type: contributionType,
            monthly: createMonthlyMap(),
          });
          typeEntry = yearEntry.byType[yearEntry.byType.length - 1];
        } else {
          typeEntry.type = contributionType;

          if (!typeEntry.monthly) {
            typeEntry.monthly = createMonthlyMap();
          }
        }

        // ----------------------------------------------
        // CALCULATE THE NEW TYPE AMOUNT
        // ----------------------------------------------

        const currentOverallAmount = getNumericAmount(
          yearEntry.monthly[normalizedMonth]
        );

        const currentTypeAmount = getNumericAmount(
          typeEntry.monthly[normalizedMonth]
        );

        const nextTypeAmount =
          operationMode === "set"
            ? amount
            : currentTypeAmount + amount;

        // Difference between old and new type amount.
        const difference = nextTypeAmount - currentTypeAmount;

        // ----------------------------------------------
        // UPDATE BOTH TOTALS
        // ----------------------------------------------

        typeEntry.monthly[normalizedMonth] = nextTypeAmount;

        yearEntry.monthly[normalizedMonth] =
          currentOverallAmount + difference;
      }

      // --------------------------------------------------
      // CASE B2: NEW YEAR FOR EXISTING MEMBER
      // --------------------------------------------------

      else {
        const monthly = createMonthlyMap();
        monthly[normalizedMonth] = amount;

        const typeMonthly = createMonthlyMap();
        typeMonthly[normalizedMonth] = amount;

        contributionDoc.contributions.push({
          year,
          monthly,
          byType: [
            {
              type: contributionType,
              monthly: typeMonthly,
            },
          ],
        });
      }
    }

    // 6. UPDATE MEMBER DETAILS

    contributionDoc.firstName = firstName;
    contributionDoc.lastName = lastName;
    contributionDoc.spouseFirstName = spouseFirstName || "";
    contributionDoc.spouseLastName = spouseLastName || "";

    // 7. ENSURE NESTED CONTRIBUTIONS ARE MARKED MODIFIED

    contributionDoc.markModified("contributions");

    // 8. SAVE

    await contributionDoc.save();

    // 9. RETURN SUCCESS

    return res.status(201).json({
      message: "Contribution saved successfully.",
      data: {
        tenantId,
        memberNumber,
        contributionType,
        amount,
        month: normalizedMonth,
        year,
        mode: operationMode,
      },
    });

  } catch (error) {
    console.error("Error processing contribution:", error);

    return res.status(500).json({
      error: "Server error occurred.",
      message:
        process.env.NODE_ENV === "development"
          ? error.message
          : undefined,
    });
  }
});

// --------------------------------------------------
// GET /api/contributions
// FETCH CONTRIBUTIONS
// --------------------------------------------------

router.get("/", verifyToken, async (req, res) => {
  try {
    let {
      tenantId,
      memberNumber,
      year,
      month,
    } = req.query;

    // 1. VALIDATE REQUEST

    if (!tenantId) {
      return res.status(400).json({
        error: "Tenant ID is required.",
      });
    }

    tenantId = String(tenantId).trim();

    memberNumber = memberNumber
      ? String(memberNumber).trim()
      : null;

    const parsedYear = Number(
      year || new Date().getFullYear()
    );

    if (
      !Number.isInteger(parsedYear) ||
      parsedYear < 2000 ||
      parsedYear > 2100
    ) {
      return res.status(400).json({
        error: "Invalid year.",
      });
    }

    const normalizedMonth = month
      ? normalizeMonth(month)
      : null;

    if (month && !normalizedMonth) {
      return res.status(400).json({
        error: `Invalid month '${month}'.`,
      });
    }

    // 2. TENANT ISOLATION

    if (
      req.user.userType !== "super" &&
      req.user.tenantId !== tenantId
    ) {
      return res.status(403).json({
        error: "Access denied. Cannot view contributions for another tenant.",
      });
    }

    // 3. MEMBER ACCOUNT RESTRICTIONS

    const isMemberAccount = [
      "user",
      "treasurer",
    ].includes(req.user.userType);

    if (isMemberAccount) {
      const member = await User.findOne({
        _id: req.user.id,
        tenantId,
      })
        .select("memberNumber")
        .lean();

      if (!member) {
        return res.status(404).json({
          error: "Member account not found.",
        });
      }

      if (
        memberNumber &&
        memberNumber !== member.memberNumber
      ) {
        return res.status(403).json({
          error: "Members can only view their own contributions.",
        });
      }

      memberNumber = member.memberNumber;
    }

    const baseQuery = { tenantId };

    // --------------------------------------------------
    // CASE 1: SPECIFIC MEMBER + SPECIFIC MONTH
    // --------------------------------------------------

    if (memberNumber && normalizedMonth) {
      const result = await Contribution.findOne(
        {
          ...baseQuery,
          memberNumber,
          "contributions.year": parsedYear,
        },
        {
          firstName: 1,
          lastName: 1,
          spouseFirstName: 1,
          spouseLastName: 1,
          tenantId: 1,
          memberNumber: 1,
          contributions: 1,
        }
      ).lean();

      if (!result) {
        if (isMemberAccount) {
          return res.status(200).json({
            data: null,
          });
        }

        return res.status(404).json({
          error: "No contribution found.",
        });
      }

      const yearData = getYearEntry(
        result.contributions || [],
        parsedYear
      );

      return res.status(200).json({
        data: {
          ...result,
          amount: getNumericAmount(
            yearData?.monthly?.[normalizedMonth]
          ),
          typeAmounts: yearData?.byType || [],
        },
      });
    }

    // --------------------------------------------------
    // CASE 2: ALL MEMBERS + SPECIFIC MONTH
    // --------------------------------------------------

    if (normalizedMonth && !memberNumber) {
      const results = await Contribution.find(
        {
          ...baseQuery,
          "contributions.year": parsedYear,
        },
        {
          firstName: 1,
          lastName: 1,
          spouseFirstName: 1,
          spouseLastName: 1,
          tenantId: 1,
          memberNumber: 1,
          contributions: 1,
        }
      ).lean();

      const data = results
        .map((doc) => {
          const yearData = getYearEntry(
            doc.contributions || [],
            parsedYear
          );

          return {
            ...doc,
            amount: getNumericAmount(
              yearData?.monthly?.[normalizedMonth]
            ),
            typeAmounts: yearData?.byType || [],
          };
        })
        .filter((doc) => doc.amount > 0);

      return res.status(200).json({ data });
    }

    // --------------------------------------------------
    // CASE 3: SPECIFIC MEMBER + ALL MONTHS
    // --------------------------------------------------

    if (memberNumber && !normalizedMonth) {
      const result = await Contribution.findOne(
        {
          ...baseQuery,
          memberNumber,
          "contributions.year": parsedYear,
        },
        {
          firstName: 1,
          lastName: 1,
          spouseFirstName: 1,
          spouseLastName: 1,
          tenantId: 1,
          memberNumber: 1,
          contributions: 1,
        }
      ).lean();

      if (!result) {
        if (isMemberAccount) {
          return res.status(200).json({
            data: null,
          });
        }

        return res.status(404).json({
          error: "No contribution found.",
        });
      }

      const yearData = getYearEntry(
        result.contributions || [],
        parsedYear
      );

      return res.status(200).json({
        data: {
          ...result,
          monthly: yearData?.monthly || {},
          typeAmounts: yearData?.byType || [],
          contributions: yearData ? [yearData] : [],
        },
      });
    }

    // --------------------------------------------------
    // CASE 4: ALL MEMBERS + ALL MONTHS
    // --------------------------------------------------

    const results = await Contribution.find(
      {
        ...baseQuery,
        "contributions.year": parsedYear,
      },
      {
        firstName: 1,
        lastName: 1,
        spouseFirstName: 1,
        spouseLastName: 1,
        tenantId: 1,
        memberNumber: 1,
        contributions: 1,
      }
    ).lean();

    const data = results.map((doc) => {
      const yearData = getYearEntry(
        doc.contributions || [],
        parsedYear
      );

      return {
        ...doc,
        monthly: yearData?.monthly || {},
        typeAmounts: yearData?.byType || [],
      };
    });

    return res.status(200).json({ data });

  } catch (error) {
    console.error("Error fetching contributions:", error);

    return res.status(500).json({
      error: "Server error occurred.",
      message:
        process.env.NODE_ENV === "development"
          ? error.message
          : undefined,
    });
  }
});

// --------------------------------------------------
// PUT /api/contributions
// ADMIN EDIT MEMBER MONTHLY PAYMENTS BY TYPE
// --------------------------------------------------

router.put("/", verifyToken, async (req, res) => {
  try {
    if (!["admin", "super"].includes(req.user?.userType)) {
      return res.status(403).json({
        error: "Only admins can edit recorded payments.",
      });
    }

    let { tenantId, memberNumber, month, year, typeAmounts } = req.body;

    if (!tenantId || !memberNumber || !month || !year || !typeAmounts || typeof typeAmounts !== "object") {
      return res.status(400).json({
        error: "Tenant, member, month, year, and typeAmounts are required.",
      });
    }

    tenantId = String(tenantId).trim();
    memberNumber = String(memberNumber).trim();
    year = Number(year);

    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      return res.status(400).json({ error: "Year must be a valid 4-digit year." });
    }

    const normalizedMonth = normalizeMonth(month);
    if (!normalizedMonth) {
      return res.status(400).json({ error: `Invalid month '${month}'.` });
    }

    if (req.user.userType !== "super" && req.user.tenantId !== tenantId) {
      return res.status(403).json({
        error: "Access denied. Cannot edit contributions for another tenant.",
      });
    }

    const tenant = await Tenant.findOne({ tenantId });
    if (!tenant) {
      return res.status(404).json({ error: "Tenant not found." });
    }
    await ensureTenantDefaults(tenant, Tenant);

    const availableTypes = getContributionTypes(tenant);

    const user = await User.findOne({ tenantId, memberNumber })
      .select("firstName lastName spouseFirstName spouseLastName")
      .lean();
    if (!user) {
      return res.status(404).json({ error: "Member not found in this tenant." });
    }

    let contributionDoc = await Contribution.findOne({ tenantId, memberNumber });
    if (!contributionDoc) {
      contributionDoc = new Contribution({
        tenantId,
        memberNumber,
        firstName: user.firstName,
        lastName: user.lastName,
        spouseFirstName: user.spouseFirstName || "",
        spouseLastName: user.spouseLastName || "",
        contributions: [{ year, monthly: createMonthlyMap(), byType: [] }],
      });
    }

    if (!Array.isArray(contributionDoc.contributions)) {
      contributionDoc.contributions = [];
    }

    let yearEntry = getYearEntry(contributionDoc.contributions, year);
    if (!yearEntry) {
      contributionDoc.contributions.push({ year, monthly: createMonthlyMap(), byType: [] });
      yearEntry = contributionDoc.contributions[contributionDoc.contributions.length - 1];
    }

    if (!yearEntry.monthly) {
      yearEntry.monthly = createMonthlyMap();
    }
    if (!Array.isArray(yearEntry.byType)) {
      yearEntry.byType = [];
    }

    for (const [rawType, rawAmount] of Object.entries(typeAmounts)) {
      const parsedAmount = Number(rawAmount === "" || rawAmount === null || rawAmount === undefined ? 0 : rawAmount);
      if (!Number.isFinite(parsedAmount) || parsedAmount < 0) {
        return res.status(400).json({
          error: `Amount for '${rawType}' must be zero or a positive number.`,
        });
      }

      const existingEntry = findTypeEntry(yearEntry.byType, rawType);
      const canonicalType =
        availableTypes.find((type) => normalizeType(type) === normalizeType(rawType)) ||
        existingEntry?.type;

      if (!canonicalType) {
        return res.status(400).json({
          error: `Invalid contribution type '${rawType}' for this tenant.`,
        });
      }

      let targetEntry = existingEntry;
      if (!targetEntry) {
        yearEntry.byType.push({
          type: canonicalType,
          monthly: createMonthlyMap(),
        });
        targetEntry = yearEntry.byType[yearEntry.byType.length - 1];
      } else {
        targetEntry.type = canonicalType;
        if (!targetEntry.monthly) {
          targetEntry.monthly = createMonthlyMap();
        }
      }

      targetEntry.monthly[normalizedMonth] = parsedAmount;
    }

    // Recompute overall month total as the sum across all contribution types
    yearEntry.monthly[normalizedMonth] = yearEntry.byType.reduce(
      (sum, entry) => sum + getNumericAmount(entry.monthly?.[normalizedMonth]),
      0
    );

    contributionDoc.firstName = user.firstName;
    contributionDoc.lastName = user.lastName;
    contributionDoc.spouseFirstName = user.spouseFirstName || "";
    contributionDoc.spouseLastName = user.spouseLastName || "";
    contributionDoc.markModified("contributions");

    await contributionDoc.save();

    return res.status(200).json({
      message: "Contribution updated successfully.",
      data: {
        tenantId,
        memberNumber,
        year,
        month: normalizedMonth,
        monthly: yearEntry.monthly,
        typeAmounts: yearEntry.byType,
      },
    });
  } catch (error) {
    console.error("Error updating contribution:", error);
    return res.status(500).json({
      error: "Server error occurred.",
      message: process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
});

module.exports = router;
