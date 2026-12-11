async function retryOnce(operation) {
  try { return await operation(); }
  catch { return await operation(); }
}
module.exports = { retryOnce };
