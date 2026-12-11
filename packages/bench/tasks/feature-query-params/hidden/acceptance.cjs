const assert = require("node:assert/strict");
const { appendQuery } = require("./lib.cjs");
const a=new URL(appendQuery("https://x.test/p?old=1#frag",{q:"a b",skip:null,n:2}));
assert.equal(a.searchParams.get("old"),"1"); assert.equal(a.searchParams.get("q"),"a b"); assert.equal(a.searchParams.get("n"),"2"); assert.equal(a.hash,"#frag");
assert.equal(appendQuery("https://x.test/p#f",{}),"https://x.test/p#f");
