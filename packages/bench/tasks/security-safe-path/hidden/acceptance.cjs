const assert=require("node:assert/strict"); const path=require("node:path"); const {resolvePublicPath}=require("./lib.cjs"); const root=path.resolve("public");
assert.equal(resolvePublicPath(root,"assets/app.js"),path.join(root,"assets","app.js"));
for(const x of ["../secret","%2e%2e/secret","%252e%252e/secret","/etc/passwd","..\\secret","%ZZ"]) assert.equal(resolvePublicPath(root,x),undefined,x);
