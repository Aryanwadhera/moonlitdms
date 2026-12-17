// Draws Moonlit Agent's launcher icons: the Moonlit mark (blue dot) on ink with "DMS Agent" underneath,
// in the same style as the Passport OS app icon (mark centred on a full-bleed ink square).
//
// Run from the repo root with any Node that can import `sharp`, for example:
//   NODE_PATH=<a node_modules folder containing sharp> node android/scripts/make-icons.mjs
//
// Writes legacy icons (mipmap-*/ic_launcher.png) and adaptive-icon foregrounds
// (mipmap-*/ic_launcher_foreground.png); the adaptive background is @color/ic_launcher_background.
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const sharp = require("sharp");

const here = dirname(fileURLToPath(import.meta.url));
const res = join(here, "..", "app", "src", "main", "res");

export const INK = "#0a0a0a"; // Passport OS app icon background
const MOONLIT_BLUE = "#1AA2F8"; // Moonlit mark
const LABEL = "DMS Agent";

// The artwork on a 1024 canvas that represents the adaptive icon's 108dp square.
// Launchers may mask everything outside the central 66dp circle (radius 313 here), so the dot and the
// label both sit inside it.
const artwork = (withBackground) => `
<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  ${withBackground ? `<rect width="1024" height="1024" fill="${INK}"/>` : ""}
  <circle cx="512" cy="452" r="132" fill="${MOONLIT_BLUE}"/>
  <text x="512" y="682" text-anchor="middle" fill="#FFFFFF"
        font-family="Helvetica Neue, Helvetica, Arial, sans-serif" font-weight="700"
        font-size="84" letter-spacing="1">${LABEL}</text>
</svg>`;

const render = (svg, size) => sharp(Buffer.from(svg), { density: 300 }).resize(size, size).png().toBuffer();

// Legacy icon: crop to the central 76dp of the 108dp canvas so the art fills the icon like Passport's does.
async function legacy(size) {
  const full = await sharp(Buffer.from(artwork(true)), { density: 300 }).resize(1024, 1024).png().toBuffer();
  const crop = Math.round((1024 * 76) / 108);
  const off = Math.round((1024 - crop) / 2);
  return sharp(full).extract({ left: off, top: off, width: crop, height: crop }).resize(size, size).png().toBuffer();
}

const densities = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };
for (const [name, k] of Object.entries(densities)) {
  const dir = join(res, `mipmap-${name}`);
  mkdirSync(dir, { recursive: true });
  await sharp(await legacy(Math.round(48 * k))).toFile(join(dir, "ic_launcher.png"));
  await sharp(await render(artwork(false), Math.round(108 * k))).toFile(join(dir, "ic_launcher_foreground.png"));
}

// A 1024px preview (full adaptive canvas with background) for reviewing the design.
await sharp(await render(artwork(true), 1024)).toFile(join(here, "icon-preview.png"));
await sharp(await legacy(1024)).toFile(join(here, "icon-legacy-preview.png"));
console.log("icons written to", res);
