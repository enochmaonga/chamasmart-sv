const TENANT_TYPES = {
  savings_chama: {
    label: "Savings Chama",
    contributionTypes: ["Monthly Savings", "Share Capital", "Emergency Fund"],
    expenseTypes: [
      { code: "MGR", label: "Merry Go Round" },
      { code: "Funeral", label: "Funeral" },
      { code: "Lunch", label: "Food" },
      { code: "Operations", label: "Operations" },
      { code: "Other", label: "Other" },
    ],
  },
  merry_go_round: {
    label: "Merry-Go-Round",
    contributionTypes: ["Merry-Go-Round", "Monthly Savings"],
    expenseTypes: [
      { code: "MGR", label: "Payout" },
      { code: "Operations", label: "Operations" },
      { code: "Other", label: "Other" },
    ],
  },
  welfare_group: {
    label: "Welfare Group",
    contributionTypes: ["Welfare Contribution", "Medical Support", "Funeral Support"],
    expenseTypes: [
      { code: "Medical", label: "Medical Support" },
      { code: "Funeral", label: "Funeral Support" },
      { code: "Emergency", label: "Emergency Support" },
      { code: "Operations", label: "Operations" },
      { code: "Other", label: "Other" },
    ],
  },
  investment_group: {
    label: "Investment Group",
    contributionTypes: ["Investment Contribution", "Share Capital", "Dividend"],
    expenseTypes: [
      { code: "Investment", label: "Investment" },
      { code: "Asset Purchase", label: "Asset Purchase" },
      { code: "Operations", label: "Operations" },
      { code: "Other", label: "Other" },
    ],
  },
};

function getTenantTypeConfig(type) {
  return TENANT_TYPES[type] || TENANT_TYPES.savings_chama;
}

function createTenantSlugBase(name) {
  return name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || "tenant";
}

async function ensureTenantDefaults(tenant, Tenant) {
  let changed = false;
  const type = TENANT_TYPES[tenant.type] ? tenant.type : "savings_chama";

  if (tenant.type !== type) {
    tenant.type = type;
    changed = true;
  }

  const typeConfig = getTenantTypeConfig(type);
  if (!tenant.contributionTypes?.length) {
    tenant.contributionTypes = typeConfig.contributionTypes;
    changed = true;
  }
  if (!tenant.expenseTypes?.length) {
    tenant.expenseTypes = typeConfig.expenseTypes;
    changed = true;
  }

  if (!tenant.slug) {
    const slugBase = createTenantSlugBase(tenant.name);
    let slug = slugBase;
    let suffix = 2;
    while (await Tenant.exists({ slug, tenantId: { $ne: tenant.tenantId } })) {
      slug = `${slugBase}-${suffix}`;
      suffix += 1;
    }
    tenant.slug = slug;
    changed = true;
  }

  if (changed) await tenant.save();
  return tenant;
}

module.exports = { TENANT_TYPES, getTenantTypeConfig, createTenantSlugBase, ensureTenantDefaults };
