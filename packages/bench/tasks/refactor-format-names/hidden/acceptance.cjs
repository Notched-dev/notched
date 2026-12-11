const assert = require("node:assert/strict"); const {formatDisplayName,formatUser,formatTeam}=require("./lib.cjs");
assert.equal(formatDisplayName("  ada", "X"),"Ada"); assert.equal(formatDisplayName(" ","X"),"X");
assert.equal(formatUser("  ada"),"Ada"); assert.equal(formatTeam("  core"),"Core");
assert.equal(formatUser(""),"Anonymous"); assert.equal(formatUser(null),"Anonymous"); assert.equal(formatTeam(" "),"Unnamed team");
