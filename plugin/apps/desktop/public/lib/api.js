// Talking to the local Notched server. Every write is two steps: a preview that returns a single-use token, then an
// apply with { token, confirm: true }. The page never writes files itself.

export async function get(path) {
  return request(path);
}

export async function post(path, body) {
  return request(path, body ?? {});
}

async function request(path, body) {
  const response = await fetch(path, body === undefined
    ? { headers: { accept: "application/json" } }
    : { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body) });
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok || (data && data.error)) {
    throw new Error((data && data.error) || `The local server answered ${response.status}.`);
  }
  return data;
}
