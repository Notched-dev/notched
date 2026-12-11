function normalizeEmail(value) { if(typeof value!=="string") return ""; return value.trim().toLowerCase(); }
module.exports = { normalizeEmail };
