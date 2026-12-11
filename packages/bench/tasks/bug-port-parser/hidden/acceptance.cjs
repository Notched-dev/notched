const assert = require("node:assert/strict");
const { parsePort } = require("./lib.cjs");
for (const value of ["", " ", "0", "65536", "12.5", "-1", "+80", "abc", "80x"]) assert.equal(parsePort(value), undefined, String(value));
assert.equal(parsePort("1"), 1);
assert.equal(parsePort("8080"), 8080);
assert.equal(parsePort("65535"), 65535);
