function activeDays(start, end) { const out=[]; for(let d=new Date(start); d<=new Date(end); d.setUTCDate(d.getUTCDate()+1)) out.push(d.toISOString().slice(0,10)); return out; }
function billableDays(start, end) { const out=[]; for(let d=new Date(start); d<=new Date(end); d.setUTCDate(d.getUTCDate()+1)) out.push(d.toISOString().slice(0,10)); return out; }
module.exports = { activeDays, billableDays };
