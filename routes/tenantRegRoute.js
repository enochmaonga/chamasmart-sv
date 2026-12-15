const express = require("express");
const router = express.Router();
const Tenant = require("../models/tenantModel");
const User = require("../models/user");
const Counter = require("../models/counter");
const { createMemberNumber } = require("../utils/memberNumber");
const { createUniqueUsername } = require("../utils/username");
const { requireSuperUser, verifyToken } = require("../middleware/authMiddleware");
const { getPasswordPolicyError } = require("../utils/passwordPolicy");
const { hashPassword } = require("../utils/passwordHash");
const TEMPORARY_PASSWORD_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const {
  getTenantTypeConfig,
  createTenantSlugBase,
  ensureTenantDefaults,
} = require("../config/tenantTypes");

// ✅ Create tenant
router.post("/register-tenant", verifyToken, requireSuperUser, async (req, res) => {
  const { name, theme, currency, type = "savings_chama" } = req.body;

  if (!name) {
    return res.status(400).json({ message: "Tenant name is required" });
  }

  try {
    if (!getTenantTypeConfig(type) || !["savings_chama", "merry_go_round", "welfare_group", "investment_group"].includes(type)) {
      return res.status(400).json({ message: "Invalid tenant type" });
    }
    const existing = await Tenant.findOne({ name });
    if (existing) {
      return res.status(409).json({ message: "Tenant already exists" });
    }

    // Auto-generate tenantId
    const lastTenant = await Tenant.findOne({})
      .sort({ tenantId: -1 })
      .collation({ locale: "en_US", numericOrdering: true });

    let newNumber = 1;
    if (lastTenant && lastTenant.tenantId?.startsWith("TN")) {
      const parsedNum = parseInt(lastTenant.tenantId.replace("TN", ""), 10);
      if (!isNaN(parsedNum)) newNumber = parsedNum + 1;
    }

    const tenantId = `TN${String(newNumber).padStart(3, "0")}`;
    const slugBase = createTenantSlugBase(name);
    let slug = slugBase;
    let suffix = 2;
    while (await Tenant.exists({ slug })) {
      slug = `${slugBase}-${suffix}`;
      suffix += 1;
    }
    const typeConfig = getTenantTypeConfig(type);

    const tenant = new Tenant({
      name,
      tenantId,
      slug,
      type,
      contributionTypes: typeConfig.contributionTypes,
      expenseTypes: typeConfig.expenseTypes,
      theme: {
        primaryColor: theme?.primaryColor || "#616161",
        accentColor: theme?.accentColor || "#666666",
        logo: theme?.logo || "/logos/default.png",
      },
      currency: currency || "Kshs",
      status: "active",
    });

    await tenant.save();

    res.status(201).json({ message: "Tenant registered successfully", tenant });
  } catch (err) {
    console.error(err);
    if (err.code === 11000) {
      return res.status(409).json({ message: "Tenant name or dashboard URL already exists" });
    }
    res.status(500).json({ message: "Error registering tenant", error: err.message });
  }
});

// ✅ List tenants
router.get("/", verifyToken, requireSuperUser, async (req, res) => {
  try {
    const tenants = await Tenant.find({}).sort({ tenantId: 1 });
    await Promise.all(tenants.map((tenant) => ensureTenantDefaults(tenant, Tenant)));
    res.json(tenants);
  } catch (err) {
    console.error("Error fetching tenants:", err);
    res.status(500).json({ message: "Server error" });
  }
});

// ✅ Get tenant info for the logged-in user (defined before /:tenantId to avoid route shadowing)
router.get("/my-tenant", verifyToken, async (req, res) => {
  try {
    const user = req.user;
    if (!user.tenantId) return res.status(400).json({ message: "User has no tenant assigned" });

    const tenant = await Tenant.findOne({ tenantId: user.tenantId });
    if (!tenant) return res.status(404).json({ message: "Tenant not found" });
    await ensureTenantDefaults(tenant, Tenant);

    res.json({
      id: tenant.tenantId,
      tenantId: tenant.tenantId,
      slug: tenant.slug,
      name: tenant.name,
      type: tenant.type,
      contributionTypes: tenant.contributionTypes,
      expenseTypes: tenant.expenseTypes,
      theme: tenant.theme,
      currency: tenant.currency,
    });
  } catch (err) {
    console.error("Error fetching user tenant:", err);
    res.status(500).json({ message: "Server error" });
  }
});

// ✅ Get a single tenant
router.get("/:tenantId", verifyToken, async (req, res) => {
  try {
    const { tenantId: tenantKey } = req.params;
    const user = req.user;

    const tenant = await Tenant.findOne({
      $or: [{ tenantId: tenantKey }, { slug: tenantKey }],
    });
    if (!tenant) {
      return res.status(404).json({ message: "Tenant not found" });
    }

    if (user.userType !== "super" && user.tenantId !== tenant.tenantId) {
      return res
        .status(403)
        .json({ message: "Not authorized to access this tenant" });
    }

    await ensureTenantDefaults(tenant, Tenant);
    res.json(tenant.toObject());
  } catch (err) {
    console.error("Error fetching tenant:", err);
    res.status(500).json({ message: "Server error" });
  }
});

router.post("/:tenantId/contribution-types", verifyToken, async (req, res) => {
  const { tenantId } = req.params;
  if (!["admin", "super"].includes(req.user?.userType)) {
    return res.status(403).json({ message: "Only tenant admins can create contribution types." });
  }
  if (req.user.userType !== "super" && req.user.tenantId !== tenantId) {
    return res.status(403).json({ message: "You cannot manage contribution types for this tenant." });
  }

  const contributionType =
    typeof req.body?.contributionType === "string" ? req.body.contributionType.trim() : "";
  if (!contributionType || contributionType.length > 50) {
    return res.status(400).json({ message: "Contribution type must be between 1 and 50 characters." });
  }

  try {
    const tenant = await Tenant.findOne({ tenantId });
    if (!tenant) return res.status(404).json({ message: "Tenant not found." });
    await ensureTenantDefaults(tenant, Tenant);

    if (
      tenant.contributionTypes.some(
        (type) => type.trim().toLocaleLowerCase() === contributionType.toLocaleLowerCase()
      )
    ) {
      return res.status(409).json({ message: "This contribution type already exists." });
    }
    if (tenant.contributionTypes.length >= 50) {
      return res.status(409).json({ message: "A tenant can have up to 50 contribution types." });
    }

    tenant.contributionTypes.push(contributionType);
    await tenant.save();
    return res.status(201).json({ contributionTypes: tenant.contributionTypes });
  } catch (error) {
    console.error("Error creating contribution type:", error);
    return res.status(500).json({ message: "Unable to create contribution type." });
  }
});

// ✅ Create admin for a tenant (Superuser only)
router.post("/:tenantId/admin", verifyToken, requireSuperUser, async (req, res) => {
  const { tenantId } = req.params;
  const { email, firstName, lastName, password, phoneNumber } = req.body;

  if (!email || !firstName || !lastName || !password) {
    return res.status(400).json({ message: "First name, last name, email, and password are required" });
  }
  const passwordError = getPasswordPolicyError(password);
  if (passwordError) {
    return res.status(400).json({ message: passwordError });
  }

  try {
    const tenant = await Tenant.findOne({ tenantId });
    if (!tenant) {
      return res.status(404).json({ message: "Tenant not found" });
    }

    const cleanEmail = email.trim().toLowerCase();
    const existingUser = await User.findOne({ email: cleanEmail, tenantId });
    if (existingUser) {
      return res.status(409).json({ message: "An admin or user with this email already exists for this tenant" });
    }

    const counter = await Counter.findOneAndUpdate(
      { tenantId, name: 'memberNumber' },
      { $inc: { value: 1 } },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );

    const memberNumber = createMemberNumber(tenant.name, counter.value);
    const username = await createUniqueUsername(firstName, lastName, User);
    const hashedPassword = await hashPassword(password);

    const newAdmin = new User({
      tenantId,
      firstName,
      lastName,
      username,
      email: cleanEmail,
      phoneNumber: phoneNumber || "",
      password: hashedPassword,
      userType: 'admin',
      memberNumber,
      state: 'Active',
      mustChangePassword: true,
      temporaryPasswordExpiresAt: new Date(Date.now() + TEMPORARY_PASSWORD_TTL_MS),
      createdAt: new Date(),
    });

    await newAdmin.save();

    const {
      password: _password,
      resetPasswordToken: _resetPasswordToken,
      resetPasswordExpires: _resetPasswordExpires,
      passwordChangeTemporaryHash: _passwordChangeTemporaryHash,
      passwordChangeTokenHash: _passwordChangeTokenHash,
      passwordChangeTokenExpiresAt: _passwordChangeTokenExpiresAt,
      ...adminData
    } = newAdmin.toObject();
    res.status(201).json({ message: "Tenant admin created successfully", admin: adminData });
  } catch (err) {
    console.error("Error creating tenant admin:", err);
    res.status(500).json({ message: "Error creating tenant admin", error: err.message });
  }
});

// ✅ Update tenant
router.put("/:tenantId", verifyToken, requireSuperUser, async (req, res) => {
  try {
    const { tenantId } = req.params;
    const { name, theme, currency, status, type } = req.body;
    if (type && !["savings_chama", "merry_go_round", "welfare_group", "investment_group"].includes(type)) {
      return res.status(400).json({ message: "Invalid tenant type" });
    }

    const tenant = await Tenant.findOne({ tenantId });

    if (!tenant) return res.status(404).json({ message: "Tenant not found" });
    if (name) tenant.name = name;
    if (theme) tenant.theme = theme;
    if (currency) tenant.currency = currency;
    if (status) tenant.status = status;
    if (type) {
      tenant.type = type;
      const typeConfig = getTenantTypeConfig(type);
      tenant.contributionTypes = typeConfig.contributionTypes;
      tenant.expenseTypes = typeConfig.expenseTypes;
    }
    await tenant.save();

    res.json({ message: "Tenant updated successfully", tenant });
  } catch (err) {
    console.error("Error updating tenant:", err);
    res.status(500).json({ message: "Server error" });
  }
});

// ✅ Delete tenant
router.delete("/:tenantId", verifyToken, requireSuperUser, async (req, res) => {
  try {
    const { tenantId } = req.params;

    const tenant = await Tenant.findOneAndDelete({ tenantId });

    if (!tenant) return res.status(404).json({ message: "Tenant not found" });

    res.json({ message: "Tenant deleted successfully" });
  } catch (err) {
    console.error("Error deleting tenant:", err);
    res.status(500).json({ message: "Server error" });
  }
});



module.exports = router;
