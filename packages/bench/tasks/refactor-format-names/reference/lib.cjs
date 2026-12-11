function formatDisplayName(name, fallback) { const value=String(name ?? "").trim(); return value ? value[0].toUpperCase()+value.slice(1) : fallback; }
function formatUser(name) { return formatDisplayName(name, "Anonymous"); }
function formatTeam(name) { return formatDisplayName(name, "Unnamed team"); }
module.exports = { formatDisplayName, formatUser, formatTeam };
