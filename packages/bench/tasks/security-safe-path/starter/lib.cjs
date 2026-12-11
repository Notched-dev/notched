const path=require("node:path");
function resolvePublicPath(root, requested) { return path.resolve(root, "."+path.sep+requested); }
module.exports = { resolvePublicPath };
