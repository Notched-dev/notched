const assert=require("node:assert/strict"); const {test}=require("node:test"); const {normalizeEmail}=require("../lib.cjs");
test("normalizes whitespace and case",()=>assert.equal(normalizeEmail("  Ada@Example.COM "),"ada@example.com"));
test("handles empty and non-string input",()=>{assert.equal(normalizeEmail("  "),""); assert.equal(normalizeEmail(null),""); assert.equal(normalizeEmail(4),"");});
