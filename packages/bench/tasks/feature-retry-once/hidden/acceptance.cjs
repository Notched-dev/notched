const assert = require("node:assert/strict");
const { retryOnce } = require("./lib.cjs");
(async () => {
 let n=0; assert.equal(await retryOnce(async()=>{ if(++n===1) throw Error("once"); return 7; }),7); assert.equal(n,2);
 n=0; assert.equal(await retryOnce(async()=>{ n++; return 3; }),3); assert.equal(n,1);
 n=0; await assert.rejects(retryOnce(async()=>{ n++; throw Error("no"); }),/no/); assert.equal(n,2);
})();
