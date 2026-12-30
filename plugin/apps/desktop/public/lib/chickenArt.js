// The pixel chicken, drawn by hand in a small grid: flat colours, hard edges, one dark outline. It runs without a head
// and stands with one. Facing right. No imports, so it can be drawn (and tested) anywhere.

export const CELLS = { width: 40, height: 32 };
export const INK = "#12162E";
const CREAM = "#FFF3D9", SHADE = "#E6CFA6", LIGHT = "#FFFBEF", ORANGE = "#FF9D2E", PINK = "#FF8FA0", RED = "#F0525F", BLUE = "#5B8DEF", WHITE = "#FFFFFF";
const { width: W, height: H } = CELLS;

/**
 * The grid as rows of colours (undefined is empty). Without a head it has four running frames; the first one is how it
 * looks when it stands still. `loose` draws only the feathers, `body` everything but those, and by default both.
 */
export function chickenCells(head, { frame = 0, part = "both" } = {}) {
  const grid = Array.from({ length: H }, () => new Array(W));
  let up = 0;
  const dot = (x, y, colour) => { x = Math.round(x); y = Math.round(y) - up; if (x >= 0 && y >= 0 && x < W && y < H) grid[y][x] = colour; };
  const box = (x, y, w, h, colour) => { for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) dot(x + i, y + j, colour); };
  const oval = (cx, cy, rx, ry, colour, low) => {
    for (let y = Math.ceil(cy - ry); y <= cy + ry; y++) for (let x = Math.ceil(cx - rx); x <= cx + rx; x++) {
      const u = (x - cx) / rx, v = (y - cy) / ry;
      if (u * u + v * v <= 1) dot(x, y, low && v - u * 0.35 > 0.45 ? low : colour);
    }
  };
  const line = (x0, y0, x1, y1, wide, colour) => {
    const steps = Math.ceil(Math.hypot(x1 - x0, y1 - y0) * 2) || 1;
    for (let i = 0; i <= steps; i++) box(Math.round(x0 + (x1 - x0) * i / steps), Math.round(y0 + (y1 - y0) * i / steps), wide, wide, colour);
  };

  // Feathers it loses on the way.
  if (!head && part !== "body") {
    box(1, 3, 2, 1, LIGHT); dot(2, 2, LIGHT);
    box(14, 1, 2, 1, LIGHT); dot(14, 2, LIGHT);
  }
  if (part === "loose") return outlined(grid);

  if (head) {
    for (const x of [15, 20]) { box(x, 24, 2, 6, ORANGE); box(x, 30, 4, 1, ORANGE); }
  } else if (frame === 0) {
    line(14, 23, 9, 26, 2, ORANGE); box(6, 25, 4, 2, ORANGE); box(6, 27, 1, 3, ORANGE);
    line(20, 23, 24, 28, 2, ORANGE); box(24, 30, 5, 1, ORANGE);
  } else if (frame === 2) {
    line(14, 23, 9, 28, 2, ORANGE); box(7, 30, 4, 1, ORANGE); box(8, 29, 2, 1, ORANGE);
    line(20, 23, 25, 25, 2, ORANGE); box(25, 26, 2, 2, ORANGE); box(25, 28, 5, 1, ORANGE);
  } else {
    // One leg under it, the other swinging past; the two frames swap legs.
    const [under, past] = frame === 1 ? [19, 14] : [15, 20];
    box(under, 22, 2, 8, ORANGE); box(under, 30, 4, 1, ORANGE);
    if (past < under) { line(past, 22, past - 2, 26, 2, ORANGE); box(past - 4, 27, 3, 1, ORANGE); }
    else { line(past, 22, past + 2, 25, 2, ORANGE); box(past + 1, 27, 4, 1, ORANGE); }
    up = 1;
  }
  // Tail: three feathers in a fan, with air between them.
  line(9, 14, 6, 6, 3, CREAM); line(8, 16, 1, 11, 3, CREAM); line(9, 19, 1, 17, 3, SHADE);
  oval(17, 18, 10.5, 6.9, CREAM, SHADE);
  // Chest and neck.
  oval(23.5, 16, 5, 5.6, CREAM);
  if (head) {
    line(22, 13, 23, 10, 6, CREAM);
    box(22, 13, 8, 2, BLUE); // the collar Notched gave it
    box(27, 15, 2, 2, BLUE);
    box(22, 2, 2, 4, RED); box(25, 1, 2, 4, RED); box(28, 2, 2, 4, RED);
    oval(25.5, 8, 5.5, 4.6, CREAM);
    box(31, 8, 4, 2, ORANGE); box(31, 10, 2, 1, ORANGE); box(30, 11, 2, 3, RED);
    box(23, 6, 3, 4, WHITE); box(28, 6, 3, 4, WHITE); box(25, 7, 1, 2, INK); box(30, 7, 1, 2, INK);
  } else {
    line(22, 12, 25, 5, 5, CREAM);
    box(24, 2, 8, 2, PINK); box(26, 2, 3, 1, WHITE);
    box(24, 4, 7, 1, CREAM); for (const x of [24, 27, 30]) box(x, 4, 2, 2, LIGHT);
  }
  // Wing: folded, or flapping up and down while it runs.
  const down = !head && frame % 2 === 1;
  if (head) { oval(15, 18, 6, 4, SHADE); oval(15, 17, 6, 3.4, LIGHT); }
  else if (down) { oval(14.5, 18, 5.5, 4.2, SHADE); oval(14.5, 17, 5.2, 3.6, LIGHT); }
  else { oval(14.5, 13.5, 4.5, 5.5, SHADE); oval(14, 12.5, 4.1, 5.2, LIGHT); }

  outlined(grid);
  // The wing needs its own edge, or it disappears into the body.
  const edge = down ? [[10, 20], [11, 21], [12, 22], [13, 22], [14, 22], [15, 22], [16, 22], [17, 21], [18, 21], [19, 20]] : head ? [[10, 20], [11, 21], [12, 21], [13, 21], [14, 21], [15, 21], [16, 21], [17, 21], [18, 21], [19, 20], [20, 19]] : [[11, 18], [12, 19], [13, 19], [14, 19], [15, 19], [16, 19], [17, 18], [18, 17], [19, 16], [19, 15], [19, 14], [19, 13]];
  for (const [x, y] of edge) dot(x, y, "#C9A872");
  return grid;
}

/** One dark line around everything drawn so far. */
function outlined(grid) {
  const drawn = grid.map((row) => [...row]);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (!drawn[y][x] && (drawn[y][x - 1] || drawn[y][x + 1] || drawn[y - 1]?.[x] || drawn[y + 1]?.[x])) grid[y][x] = INK;
  }
  return grid;
}

/** One path per colour, one unit per pixel, with (0, 0) at the top left. */
function shapes(cells) {
  const paths = new Map();
  cells.forEach((row, y) => {
    for (let x = 0; x < W; ) {
      let end = x + 1;
      while (end < W && row[end] === row[x]) end++;
      if (row[x]) paths.set(row[x], `${paths.get(row[x]) ?? ""}M${x} ${y}h${end - x}v1h${x - end}z`);
      x = end;
    }
  });
  return [...paths].map(([colour, d]) => `<path fill="${colour}" d="${d}"/>`).join("");
}

/** The chicken standing still, as SVG shapes. */
export function chickenShapes(head) {
  return shapes(chickenCells(head));
}

/** The same chicken with what it needs to move; views/chicken.css plays it. Without that it looks like chickenShapes. */
export function movingShapes(head) {
  if (head) return `${shapes(chickenCells(true))}<path class="chicken-lids" fill="${SHADE}" d="M23 6h3v3h-3zM28 6h3v3h-3z"/><path class="chicken-lids" fill="${INK}" d="M23 9h3v1h-3zM28 9h3v1h-3z"/>`;
  const frames = [0, 1, 2, 3].map((frame) => `<g class="chicken-frame chicken-frame-${frame}">${shapes(chickenCells(false, { frame, part: "body" }))}</g>`).join("");
  return `<g class="chicken-loose">${shapes(chickenCells(false, { part: "loose" }))}</g>${frames}`;
}
