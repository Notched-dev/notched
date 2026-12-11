function parseCents(value) { if(typeof value!=="string"||!/^\d+(?:\.\d{1,2})?$/.test(value)) return undefined; const [whole, fraction=""]=value.split("."); return Number(whole)*100+Number((fraction+"00").slice(0,2)); }
module.exports = { parseCents };
