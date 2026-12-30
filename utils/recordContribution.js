const User = require("../models/user");
const Contribution = require("../models/contributionModel");
const Tenant = require("../models/tenantModel");
const { ensureTenantDefaults } = require("../config/tenantTypes");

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

function normalizeMonth(month) {
  if (!month) return null;
  const cleaned = String(month).trim().toLowerCase();
  const fullMonth = VALID_MONTHS.find((item) => item.toLowerCase() === cleaned);
  if (fullMonth) return fullMonth;
  return MONTH_ABBREVIATIONS[cleaned] || null;
}

function normalizeType(type) {
  return String(type || "").trim().toLowerCase();
}

function createMonthlyMap(initialAmount = 0) {
  return Object.fromEntries(VALID_MONTHS.map((month) => [month, initialAmount]));
}

function getNumericAmount(value) {
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : 0;
}

function getYearEntry(contributions, year) {
  return contributions.find((entry) => Number(entry.year) === Number(year));
}

function findTypeEntry(byType, contributionType) {
  const normalizedType = normalizeType(contributionType);
  return byType.find((entry) => normalizeType(entry.type) === normalizedType);
}

function getContributionTypes(tenant) {
  return Array.isArray(tenant.contributionTypes) ? tenant.contributionTypes : [];
}

function createHttpError(statusCode, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  Object.assign(err, extra);
  return err;
}

async function resolveTenantContributionType(tenantId, requestedType) {
  const tenant = await Tenant.findOne({ tenantId });
  if (!tenant) {
    throw createHttpError(404, "Tenant not found.");
  }

  await ensureTenantDefaults(tenant, Tenant);
  const availableTypes = getContributionTypes(tenant);
  if (!availableTypes.length) {
    throw createHttpError(400, "No contribution types are configured for this tenant.");
  }

  const candidate = String(requestedType || availableTypes[0]).trim();
  const canonicalType = availableTypes.find(
    (type) => normalizeType(type) === normalizeType(candidate)
  );

  if (!canonicalType) {
    throw createHttpError(400, "Invalid contribution type for this tenant.", {
      requestedType: candidate,
      availableTypes,
    });
  }

  return { tenant, canonicalType };
}

/**
 * Shared helper used by both manual contribution recording and M-Pesa callback settlement.
 */
async function applyContribution({
  tenantId,
  memberNumber,
  contributionType,
  amount,
  month,
  year,
  mode = "add",
}) {
  const cleanTenantId = String(tenantId || "").trim();
  const cleanMemberNumber = String(memberNumber || "").trim();
  const parsedYear = Number(year);
  const parsedAmount = Number(amount);
  const operationMode = mode || "add";

  if (!["add", "set"].includes(operationMode)) {
    throw createHttpError(400, "Invalid contribution mode. Use 'add' or 'set'.");
  }

  if (
    !Number.isFinite(parsedAmount) ||
    (operationMode === "set" ? parsedAmount < 0 : parsedAmount <= 0)
  ) {
    throw createHttpError(
      400,
      operationMode === "set"
        ? "Amount must be zero or a positive number."
        : "Amount must be a positive number."
    );
  }

  if (!Number.isInteger(parsedYear) || parsedYear < 2000 || parsedYear > 2100) {
    throw createHttpError(400, "Year must be a valid 4-digit year.");
  }

  const normalizedMonth = normalizeMonth(month);
  if (!normalizedMonth) {
    throw createHttpError(400, `Invalid month '${month}'.`);
  }

  const { canonicalType } = await resolveTenantContributionType(cleanTenantId, contributionType);

  const user = await User.findOne({
    tenantId: cleanTenantId,
    memberNumber: cleanMemberNumber,
  })
    .select("firstName lastName spouseFirstName spouseLastName")
    .lean();

  if (!user) {
    throw createHttpError(404, "Member not found in this tenant.");
  }

  const { firstName, lastName, spouseFirstName, spouseLastName } = user;

  let contributionDoc = await Contribution.findOne({
    tenantId: cleanTenantId,
    memberNumber: cleanMemberNumber,
  });

  if (!contributionDoc) {
    const monthly = createMonthlyMap();
    monthly[normalizedMonth] = parsedAmount;

    const typeMonthly = createMonthlyMap();
    typeMonthly[normalizedMonth] = parsedAmount;

    contributionDoc = new Contribution({
      tenantId: cleanTenantId,
      memberNumber: cleanMemberNumber,
      firstName,
      lastName,
      spouseFirstName: spouseFirstName || "",
      spouseLastName: spouseLastName || "",
      contributions: [
        {
          year: parsedYear,
          monthly,
          byType: [
            {
              type: canonicalType,
              monthly: typeMonthly,
            },
          ],
        },
      ],
    });
  } else {
    if (!Array.isArray(contributionDoc.contributions)) {
      contributionDoc.contributions = [];
    }

    const yearEntry = getYearEntry(contributionDoc.contributions, parsedYear);
    if (yearEntry) {
      if (!yearEntry.monthly) {
        yearEntry.monthly = createMonthlyMap();
      }
      if (!Array.isArray(yearEntry.byType)) {
        yearEntry.byType = [];
      }

      let typeEntry = findTypeEntry(yearEntry.byType, canonicalType);
      if (!typeEntry) {
        yearEntry.byType.push({
          type: canonicalType,
          monthly: createMonthlyMap(),
        });
        typeEntry = yearEntry.byType[yearEntry.byType.length - 1];
      } else {
        typeEntry.type = canonicalType;
        if (!typeEntry.monthly) {
          typeEntry.monthly = createMonthlyMap();
        }
      }

      const currentOverallAmount = getNumericAmount(yearEntry.monthly[normalizedMonth]);
      const currentTypeAmount = getNumericAmount(typeEntry.monthly[normalizedMonth]);
      const nextTypeAmount =
        operationMode === "set" ? parsedAmount : currentTypeAmount + parsedAmount;
      const difference = nextTypeAmount - currentTypeAmount;

      typeEntry.monthly[normalizedMonth] = nextTypeAmount;
      yearEntry.monthly[normalizedMonth] = currentOverallAmount + difference;
    } else {
      const monthly = createMonthlyMap();
      monthly[normalizedMonth] = parsedAmount;

      const typeMonthly = createMonthlyMap();
      typeMonthly[normalizedMonth] = parsedAmount;

      contributionDoc.contributions.push({
        year: parsedYear,
        monthly,
        byType: [
          {
            type: canonicalType,
            monthly: typeMonthly,
          },
        ],
      });
    }
  }

  contributionDoc.firstName = firstName;
  contributionDoc.lastName = lastName;
  contributionDoc.spouseFirstName = spouseFirstName || "";
  contributionDoc.spouseLastName = spouseLastName || "";
  contributionDoc.markModified("contributions");

  await contributionDoc.save();

  return {
    tenantId: cleanTenantId,
    memberNumber: cleanMemberNumber,
    contributionType: canonicalType,
    amount: parsedAmount,
    month: normalizedMonth,
    year: parsedYear,
    mode: operationMode,
  };
}

module.exports = {
  VALID_MONTHS,
  normalizeMonth,
  normalizeType,
  createMonthlyMap,
  getNumericAmount,
  getYearEntry,
  findTypeEntry,
  getContributionTypes,
  resolveTenantContributionType,
  applyContribution,
};
