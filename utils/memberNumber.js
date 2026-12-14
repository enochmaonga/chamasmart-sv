function createMemberNumber(groupName, sequence) {
  const words = String(groupName || "").trim().split(/\s+/).filter(Boolean);
  const prefix = words.length > 1
    ? words.slice(0, 2).map((word) => Array.from(word)[0]).join("")
    : Array.from(words[0] || "").slice(0, 2).join("");

  if (!prefix) {
    throw new Error("A group name is required to generate a member number.");
  }

  return `${prefix.toUpperCase()}${String(sequence).padStart(3, "0")}`;
}

module.exports = { createMemberNumber };
