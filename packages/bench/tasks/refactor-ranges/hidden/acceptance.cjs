const assert=require("node:assert/strict"); const {activeDays,billableDays}=require("./lib.cjs");
const expected=["2026-01-30","2026-01-31","2026-02-01"]; assert.deepEqual(activeDays("2026-01-30T12:00:00Z","2026-02-01T04:00:00Z"),expected); assert.deepEqual(billableDays("2026-01-30","2026-02-01"),expected); assert.deepEqual(activeDays("2026-02-01","2026-01-30"),[]);
