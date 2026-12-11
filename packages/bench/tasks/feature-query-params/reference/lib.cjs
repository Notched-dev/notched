function appendQuery(url, params) {
  const [beforeHash, hash = ""] = String(url).split("#", 2);
  const additions = new URLSearchParams();
  for (const [key, value] of Object.entries(params ?? {})) if (value !== null && value !== undefined) additions.append(key, String(value));
  const extra = additions.toString();
  if (!extra) return String(url);
  return `${beforeHash}${beforeHash.includes("?") ? "&" : "?"}${extra}${hash ? `#${hash}` : ""}`;
}
module.exports = { appendQuery };
