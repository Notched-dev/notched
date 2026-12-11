const assert=require("node:assert/strict"); const {test}=require("node:test"); const {parseCents}=require("../lib.cjs");
test("parses exact cents without floating point rounding",()=>{assert.equal(parseCents("12"),1200);assert.equal(parseCents("12.3"),1230);assert.equal(parseCents("12.34"),1234);assert.equal(parseCents("0.01"),1);});
test("rejects malformed or out-of-scope amounts",()=>{for(const x of ["-1","1.001","abc","1."," 1"]) assert.equal(parseCents(x),undefined);});
