const assert = require("node:assert/strict");
const { joinUrl } = require("./lib.cjs");
assert.equal(joinUrl("https://x.test/api/", "/users"), "https://x.test/api/users");
assert.equal(joinUrl("https://x.test/api", "users"), "https://x.test/api/users");
assert.equal(joinUrl("https://x.test/api?token=redacted", "users"), "https://x.test/api/users?token=redacted");
assert.equal(joinUrl("https://x.test/api", ""), "https://x.test/api");
