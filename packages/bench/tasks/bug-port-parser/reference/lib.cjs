function parsePort(value) {
  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) return undefined;
  const port = Number(value.trim());
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
}
module.exports = { parsePort };
