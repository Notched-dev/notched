const path=require("node:path");
function resolvePublicPath(root, requested) {
  if(typeof requested!=="string"||!requested||requested.includes("\\")) return undefined;
  let decoded=requested;
  // Reject traversal after repeated decoding as well: downstream URL and proxy layers may decode again.
  for(let i=0;i<3;i++) { try { const next=decodeURIComponent(decoded); if(next===decoded) break; decoded=next; } catch { return undefined; } }
  if(path.isAbsolute(decoded)||decoded.split("/").some((part)=>part==="..")) return undefined;
  const base=path.resolve(root), target=path.resolve(base,decoded);
  return target===base||target.startsWith(base+path.sep)?target:undefined;
}
module.exports = { resolvePublicPath };
