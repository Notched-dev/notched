function joinUrl(base, path) {
  const left = String(base).replace(/\/+$/, "");
  const right = String(path).replace(/^\/+/, "");
  if (!right) return left;
  const queryAt = left.indexOf("?");
  if (queryAt < 0) return `${left}/${right}`;
  const pathname = left.slice(0, queryAt).replace(/\/+$/, "");
  const query = left.slice(queryAt);
  return `${pathname}/${right}${query}`;
}
module.exports = { joinUrl };
