// Renders Moonlit Agent's launcher PNGs from the SVGs written by scripts/build_icon.py
// (Moonlit dot above "DMS Agent" in Quicksand, left-aligned, Passport app-icon layout).
//
//   python android/scripts/build_icon.py
//   NODE_PATH=<a node_modules folder containing sharp> node android/scripts/make-icons.mjs
//
// Writes mipmap-*/ic_launcher.png (full icon) and mipmap-*/ic_launcher_foreground.png (adaptive
// foreground); the adaptive background is @color/ic_launcher_background (#111111).
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const sharp = require("sharp");

const here = dirname(fileURLToPath(import.meta.url));
const res = join(here, "..", "app", "src", "main", "res");
const icon = readFileSync(join(here, "icon", "icon.svg"));
const fg = readFileSync(join(here, "icon", "adaptive-foreground.svg"));

const png = (svg, size) => sharp(svg, { density: 600 }).resize(size, size).png().toBuffer();

const densities = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };
for (const [name, k] of Object.entries(densities)) {
  const dir = join(res, `mipmap-${name}`);
  mkdirSync(dir, { recursive: true });
  await sharp(await png(icon, Math.round(48 * k))).toFile(join(dir, "ic_launcher.png"));
  await sharp(await png(fg, Math.round(108 * k))).toFile(join(dir, "ic_launcher_foreground.png"));
}
await sharp(await png(icon, 1024)).toFile(join(here, "icon", "icon-1024.png"));
console.log("icons written to", res);
