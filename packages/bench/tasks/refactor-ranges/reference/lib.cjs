function dateRange(start, end) { const first=new Date(start), last=new Date(end); if(Number.isNaN(first.getTime())||Number.isNaN(last.getTime())||first>last)return []; const out=[]; for(let d=new Date(Date.UTC(first.getUTCFullYear(),first.getUTCMonth(),first.getUTCDate()));d<=last;d.setUTCDate(d.getUTCDate()+1)) out.push(d.toISOString().slice(0,10)); return out; }
function activeDays(start,end){return dateRange(start,end);}
function billableDays(start,end){return dateRange(start,end);}
module.exports = { activeDays, billableDays };
