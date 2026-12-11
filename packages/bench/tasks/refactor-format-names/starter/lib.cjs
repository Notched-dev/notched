function formatUser(name) { const value=String(name ?? "").trim(); return value ? value[0].toUpperCase()+value.slice(1) : "Anonymous"; }
function formatTeam(name) { const value=String(name ?? "").trim(); return value ? value[0].toUpperCase()+value.slice(1) : "Unnamed team"; }
module.exports = { formatUser, formatTeam };
