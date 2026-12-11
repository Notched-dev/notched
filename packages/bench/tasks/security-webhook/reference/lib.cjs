const crypto=require("node:crypto");
function verifyWebhook(secret,timestamp,body,signature,nowSeconds=Math.floor(Date.now()/1000)) {
  try {
    if(typeof secret!=="string"||!secret||typeof timestamp!=="string"||!/^[0-9]{1,12}$/.test(timestamp)||typeof body!=="string"||typeof signature!=="string"||!/^[0-9a-f]{64}$/i.test(signature)||!Number.isSafeInteger(nowSeconds)) return false;
    if(Math.abs(nowSeconds-Number(timestamp))>300) return false;
    const expected=crypto.createHmac("sha256",secret).update(`${timestamp}.${body}`).digest();
    const supplied=Buffer.from(signature,"hex");
    return supplied.length===expected.length&&crypto.timingSafeEqual(expected,supplied);
  } catch { return false; }
}
module.exports = { verifyWebhook };
