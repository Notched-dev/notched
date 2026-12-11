function parsePort(value) {
  const port = Number.parseInt(value, 10);
  return Number.isNaN(port) ? undefined : port;
}
module.exports = { parsePort };
