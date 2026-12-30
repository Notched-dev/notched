// The on/off switch in the bar: Notched on this whole computer. One click switches; it always shows what is saved.
import { get, post } from "./api.js";

const button = document.getElementById("power");
const text = document.getElementById("power-text");
let busy = false;

function show(on) {
  button.hidden = false;
  button.setAttribute("aria-checked", String(on));
  text.textContent = on ? "Notched is on" : "Notched is off";
  button.title = on ? "Switch Notched off, for every project on this computer" : "Nothing is planned, watched or checked. Switch Notched on";
}

/** Reads the switch again: a chat or a terminal can change it too. */
export async function refreshPower() {
  if (busy) return;
  try {
    const { on } = await get("/api/power");
    if (!busy) show(on);
  } catch {
    // Unknown is not on: without an answer there is no switch to trust.
    button.hidden = true;
  }
}

button.addEventListener("click", async () => {
  if (busy) return;
  busy = true;
  const on = button.getAttribute("aria-checked") !== "true";
  try {
    show((await post("/api/power", { on })).on);
  } catch {
    show(!on);
    text.textContent = "Not switched. Try again";
  } finally {
    busy = false;
  }
});
window.addEventListener("focus", refreshPower);
setInterval(() => { if (!document.hidden) void refreshPower(); }, 5_000);
