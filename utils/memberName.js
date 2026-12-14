function getMemberDisplayName(member) {
  const primaryName = [member?.firstName, member?.lastName].filter(Boolean).join(" ").trim();
  const spouseName = [member?.spouseFirstName, member?.spouseLastName]
    .filter(Boolean)
    .join(" ")
    .trim();

  return spouseName ? [primaryName, spouseName].filter(Boolean).join(" & ") : primaryName;
}

module.exports = { getMemberDisplayName };
