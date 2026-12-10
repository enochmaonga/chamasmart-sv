// routes/superUserDashboard.js
const express = require("express");
const router = express.Router();
const User = require("../models/user");
const Tenant = require("../models/tenantModel");
const { ensureTenantDefaults } = require("../config/tenantTypes");
const { verifyToken, requireSuperUser } = require("../middleware/authMiddleware");

// Super user dashboard stats
router.get("/super-stats", verifyToken, requireSuperUser, async (req, res) => {
  try {
    const tenantDocuments = await Tenant.find({});
    await Promise.all(tenantDocuments.map((tenant) => ensureTenantDefaults(tenant, Tenant)));
    const [totalTenants, totalUsers, tenantsWithCounts] = await Promise.all([
      Tenant.countDocuments(),
      User.countDocuments(),
      Tenant.aggregate([
        {
          $lookup: {
            from: "users",
            let: { tid: "$tenantId" },
            pipeline: [
              { $match: { $expr: { $eq: ["$tenantId", "$$tid"] } } },
              { $count: "count" },
            ],
            as: "userStats",
          },
        },
        {
          $project: {
            name: 1,
            tenantId: 1,
            slug: 1,
            type: 1,
            contributionTypes: 1,
            expenseTypes: 1,
            currency: { $ifNull: ["$currency", "Kshs"] },
            theme: 1,
            status: { $ifNull: ["$status", "active"] },
            totalUsers: {
              $ifNull: [{ $arrayElemAt: ["$userStats.count", 0] }, 0],
            },
          },
        },
      ]),
    ]);

    res.json({
      totalTenants,
      totalUsers,
      tenants: tenantsWithCounts,
    });
  } catch (err) {
    console.error("Error fetching super user stats:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// Toggle tenant status (superuser)
router.put("/tenants/:tenantId/toggle-status", verifyToken, requireSuperUser, async (req, res) => {
  try {
    const { tenantId } = req.params;
    const tenant = await Tenant.findOne({ tenantId });
    if (!tenant) return res.status(404).json({ error: "Tenant not found" });

    tenant.status = tenant.status === "active" ? "inactive" : "active";
    await tenant.save();

    res.json({ message: `Tenant is now ${tenant.status}`, tenant });
  } catch (err) {
    console.error("Error toggling tenant status:", err);
    res.status(500).json({ error: "Server error" });
  }
});

module.exports = router;
