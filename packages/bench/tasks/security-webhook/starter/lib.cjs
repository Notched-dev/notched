const crypto=require("node:crypto");
function verifyWebhook(secret,timestamp,body,signature,nowSeconds=Math.floor(Date.now()/1000)) { const expected=crypto.createHmac("sha256",secret).update(`${timestamp}.${body}`).digest("hex"); return expected===signature; }
module.exports = { verifyWebhook };
