function normalizeUsernamePart(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

async function createUniqueUsername(firstName, lastName, User) {
  const nameParts = [normalizeUsernamePart(firstName), normalizeUsernamePart(lastName)].filter(Boolean);
  const base = (nameParts.join(".") || "member").slice(0, 40);
  let username = base;
  let suffix = 2;

  while (await User.exists({ username })) {
    username = `${base.slice(0, 36)}${suffix}`;
    suffix += 1;
  }

  return username;
}

module.exports = { createUniqueUsername };
