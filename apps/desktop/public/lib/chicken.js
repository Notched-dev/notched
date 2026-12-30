// The chicken: your coding agent, never Notched. Without a head when Notched caught it, with its head back on when it put
// that right. Notched gives it a head.

import { CELLS, chickenShapes, movingShapes } from "./chickenArt.js";
import { html, toString } from "./ui.js";

/** For the list: two screen pixels per drawn pixel, so the edges stay sharp. */
export function chickenSvg(head) {
  return `<svg class="chicken-art${head ? "" : " chicken-runs"}" viewBox="0 0 ${CELLS.width} ${CELLS.height}" shape-rendering="crispEdges" aria-hidden="true" focusable="false">${movingShapes(head)}</svg>`;
}

/** Pointing at a headless chicken makes it run again. A run that is still going is left to finish. */
export function runWhenPointedAt(root) {
  root.addEventListener("pointerover", (event) => {
    const art = event.target.closest?.("button.chicken")?.querySelector(".chicken-runs");
    if (!art || art.getAnimations({ subtree: true }).some((animation) => animation.playState === "running")) return;
    art.classList.remove("chicken-runs");
    void art.getBoundingClientRect(); // so the run starts again
    art.classList.add("chicken-runs");
  });
}

/* ------------------------------------------------------------------ cluck and hop */

let audio;
let cluck;

/** One short cluck and a hop, only when someone clicks the chicken. styles: no hop for people who turned off motion. */
export async function cluckAndHop(button) {
  button.classList.remove("hop");
  void button.offsetWidth; // so a second click starts the hop again
  button.classList.add("hop");
  try {
    audio ??= new AudioContext();
    if (audio.state === "suspended") await audio.resume();
    // Two real hens by Joseph Sardin (bigsoundbank.com, CC0).
    cluck ??= fetch("./sounds/cluck.mp3").then((response) => response.arrayBuffer()).then((bytes) => audio.decodeAudioData(bytes));
    const source = audio.createBufferSource();
    source.buffer = await cluck;
    source.connect(audio.destination);
    source.start();
  } catch {
    cluck = undefined; // No sound device: the chicken only hops.
  }
}

/* ------------------------------------------------------------------ share this chicken */

const WIDTH = 1200, HEIGHT = 675, FILE_NAME = "notched-chicken.png";
const DISPLAY = "'Arial Black',Arial,sans-serif", NIGHT = "#1B2140", FLOOR = "#12172F", PALE = "#DFE4FF";

function backdrop(head) {
  // Blocks of dust behind it while it runs, each a multiple of the chicken's own pixel.
  const dust = [[610, 540, 36], [560, 516, 24], [520, 552, 24], [470, 528, 12], [430, 552, 12]].map(([x, y, size], index) => `<rect x="${x}" y="${y}" width="${size}" height="${size}" fill="${PALE}" opacity="${0.4 - index * 0.06}"/>`).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}" shape-rendering="crispEdges"><rect width="${WIDTH}" height="${HEIGHT}" fill="${NIGHT}"/><rect y="552" width="${WIDTH}" height="123" fill="${FLOOR}"/>${head ? "" : dust}<g transform="translate(660 204) scale(12)">${chickenShapes(head)}</g></svg>`;
}

function loadPicture(head) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("The chicken could not be drawn."));
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(backdrop(head))}`;
  });
}

/** The text's size and lines: one line when it fits at a good size, else the largest that fits in two above the chicken. */
function fit(pen, text) {
  const words = text.split(/\s+/).filter(Boolean);
  for (let size = 80; size >= 60; size -= 4) {
    pen.font = `900 ${size}px ${DISPLAY}`;
    if (pen.measureText(words.join(" ")).width <= 1060) return { size, lines: [words.join(" ")] };
  }
  for (let size = 80; ; size -= 4) {
    pen.font = `900 ${size}px ${DISPLAY}`;
    const lines = [];
    for (const word of words) {
      const longer = lines.length ? `${lines.at(-1)} ${word}` : word;
      if (lines.length && pen.measureText(longer).width <= 1060) lines[lines.length - 1] = longer;
      else lines.push(word);
    }
    if (size <= 24 || (lines.length <= 2 && lines.every((line) => pen.measureText(line).width <= 1060))) return { size, lines: lines.slice(0, 2) };
  }
}

function paint(canvas, image, text) {
  const pen = canvas.getContext("2d");
  pen.drawImage(image, 0, 0, WIDTH, HEIGHT);
  pen.fillStyle = "#FFFFFF";
  const { size, lines } = fit(pen, text);
  lines.forEach((line, index) => pen.fillText(line, 70, 54 + size + index * size * 1.15, 1060));
  pen.fillStyle = PALE;
  pen.font = "600 26px 'Segoe UI',Arial,sans-serif";
  pen.fillText("notched.dev", 72, 634);
}

/** Shows the picture first; then the user saves or copies it. It is made here, in the page, and sent nowhere. */
export async function shareChicken({ head, share }) {
  const opener = document.activeElement;
  const image = await loadPicture(head);
  const layer = document.createElement("div");
  layer.className = "dialog-backdrop";
  layer.innerHTML = toString(html`
    <div class="dialog chicken-share" role="dialog" aria-modal="true" aria-labelledby="chicken-share-title">
      <header><h2 id="chicken-share-title">Share this chicken</h2></header>
      <div class="dialog-body">
        <canvas width="${WIDTH}" height="${HEIGHT}" role="img" aria-label="${head ? "The picture: a chicken with its head on, and your line" : "The picture: a chicken without a head, and your line"}"></canvas>
        <div class="field"><label for="chicken-line">The line on the picture</label><input id="chicken-line" class="input" type="text" maxlength="80" value="${share}" autocomplete="off"></div>
        <p class="muted small" role="status" data-said>Nothing is uploaded. The picture stays on this computer until you share it.</p>
      </div>
      <footer>
        <button type="button" class="btn ghost" data-do="close">Close</button>
        <button type="button" class="btn" data-do="copy">Copy picture</button>
        <button type="button" class="btn primary" data-do="save">Save picture</button>
      </footer>
    </div>`);
  const canvas = layer.querySelector("canvas");
  const input = layer.querySelector("input");
  const say = (text) => { layer.querySelector("[data-said]").textContent = text; };
  const file = () => new Promise((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("no picture"))), "image/png"));
  const close = () => { layer.remove(); document.removeEventListener("keydown", onKey); opener?.focus?.(); };
  const onKey = (event) => {
    if (event.key === "Escape") close();
    if (event.key !== "Tab") return;
    // Tab stays inside the dialog.
    const stops = [...layer.querySelectorAll("input, button")];
    const edge = event.shiftKey ? stops[0] : stops.at(-1);
    if (document.activeElement !== edge && layer.contains(document.activeElement)) return;
    event.preventDefault();
    (event.shiftKey ? stops.at(-1) : stops[0]).focus();
  };
  input.addEventListener("input", () => paint(canvas, image, input.value));
  layer.addEventListener("click", async (event) => {
    const action = event.target.closest?.("[data-do]")?.dataset.do;
    if (action === "close" || event.target === layer) return close();
    if (action === "copy") {
      try {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": file() })]);
        say("Copied. Paste it where you want it.");
      } catch {
        say("Couldn't copy the picture. Save it instead.");
      }
    }
    if (action === "save") {
      const link = document.createElement("a");
      link.href = URL.createObjectURL(await file());
      link.download = FILE_NAME;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
    }
  });
  document.addEventListener("keydown", onKey);
  document.body.append(layer);
  paint(canvas, image, input.value);
  input.focus();
}
