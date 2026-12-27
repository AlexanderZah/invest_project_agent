// Генерация иконок и сплэшей для «ДивКэш»: SVG -> PNG (sharp).
// Пишет:
//   frontend/icons/*            — для PWA-манифеста и favicon
//   android/app/src/main/res/…  — mipmap-* (legacy + adaptive foreground) и splash
import sharp from "sharp";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const mobileDir = path.resolve(here, "..");
const repoDir = path.resolve(mobileDir, "..");
const frontendIcons = path.resolve(repoDir, "frontend", "icons");
const resDir = path.resolve(mobileDir, "android", "app", "src", "main", "res");

const BG = "#0f172a";
const ACCENT = "#38bdf8";

// Содержимое иконки: монета с ₽. Рисуется в системе координат 1024×1024.
// outer diameter кольца = 2*250 + 44 = 544 (~53% холста) — влезает в safe zone
// adaptive-иконки (66/108 ≈ 61%) и maskable (80%).
function contentSvg(scale = 1) {
  const s = scale;
  return `
  <g transform="translate(512 512) scale(${s}) translate(-512 -512)">
    <defs>
      <linearGradient id="coin" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#7dd3fc"/>
        <stop offset="1" stop-color="#0ea5e9"/>
      </linearGradient>
    </defs>
    <circle cx="512" cy="512" r="250" fill="#38bdf8" fill-opacity="0.12"/>
    <circle cx="512" cy="512" r="250" fill="none" stroke="url(#coin)" stroke-width="44"/>
    <g fill="none" stroke="#e2e8f0" stroke-width="56" stroke-linecap="round" stroke-linejoin="round">
      <path d="M448 330 V 690"/>
      <path d="M448 330 H 556 A 100 100 0 0 1 556 530 H 448"/>
      <path d="M392 600 H 632"/>
    </g>
  </g>`;
}

function bgSvg(rx) {
  return `
    <defs>
      <radialGradient id="glow" cx="0.5" cy="0.42" r="0.75">
        <stop offset="0" stop-color="#1e293b"/>
        <stop offset="1" stop-color="${BG}"/>
      </radialGradient>
    </defs>
    <rect x="0" y="0" width="1024" height="1024" rx="${rx}" fill="url(#glow)"/>`;
}

function appIconSvg(rx = 224, scale = 1) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
    ${bgSvg(rx)}
    ${contentSvg(scale)}
  </svg>`;
}

function roundIconSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
    <defs>
      <radialGradient id="glow" cx="0.5" cy="0.42" r="0.75">
        <stop offset="0" stop-color="#1e293b"/>
        <stop offset="1" stop-color="${BG}"/>
      </radialGradient>
      <clipPath id="round"><circle cx="512" cy="512" r="512"/></clipPath>
    </defs>
    <g clip-path="url(#round)">
      <rect x="0" y="0" width="1024" height="1024" fill="url(#glow)"/>
      ${contentSvg(1)}
    </g>
  </svg>`;
}

function foregroundSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
    ${contentSvg(1)}
  </svg>`;
}

function splashSvg(w, h) {
  const size = Math.min(w, h);
  const scale = (size * 0.34) / 544; // диаметр монеты ≈ 34% меньшей стороны
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
    <rect width="${w}" height="${h}" fill="${BG}"/>
    <g transform="translate(${w / 2} ${h / 2}) scale(${scale}) translate(-512 -512)">
      ${contentSvg(1)}
    </g>
  </svg>`;
}

async function render(svg, size, outPath) {
  await mkdir(path.dirname(outPath), { recursive: true });
  await sharp(Buffer.from(svg)).resize(size, size).png().toFile(outPath);
}

// ---------- frontend/icons ----------
await mkdir(frontendIcons, { recursive: true });
await render(appIconSvg(224), 512, path.join(frontendIcons, "icon-512.png"));
await render(appIconSvg(224), 192, path.join(frontendIcons, "icon-192.png"));
await render(appIconSvg(0), 512, path.join(frontendIcons, "icon-maskable-512.png"));
await render(appIconSvg(0), 180, path.join(frontendIcons, "apple-touch-icon.png"));
await render(appIconSvg(224), 32, path.join(frontendIcons, "favicon-32.png"));
console.log("[gen-icons] frontend/icons готовы");

// ---------- android ----------
if (existsSync(resDir)) {
  const densities = {
    mdpi: 1,
    hdpi: 1.5,
    xhdpi: 2,
    xxhdpi: 3,
    xxxhdpi: 4,
  };
  for (const [dpi, k] of Object.entries(densities)) {
    const dir = path.join(resDir, `mipmap-${dpi}`);
    await render(appIconSvg(224), Math.round(48 * k), path.join(dir, "ic_launcher.png"));
    await render(roundIconSvg(), Math.round(48 * k), path.join(dir, "ic_launcher_round.png"));
    await render(foregroundSvg(), Math.round(108 * k), path.join(dir, "ic_launcher_foreground.png"));
  }

  // Фон adaptive-иконки
  const icBg = path.join(resDir, "values", "ic_launcher_background.xml");
  await writeFile(
    icBg,
    `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">${BG}</color>\n</resources>\n`
  );

  // Сплэши: перерисовываем все существующие splash.png под их размеры
  const splashDirs = [
    "drawable",
    "drawable-land-mdpi", "drawable-land-hdpi", "drawable-land-xhdpi",
    "drawable-land-xxhdpi", "drawable-land-xxxhdpi",
    "drawable-port-mdpi", "drawable-port-hdpi", "drawable-port-xhdpi",
    "drawable-port-xxhdpi", "drawable-port-xxxhdpi",
  ];
  for (const d of splashDirs) {
    const p = path.join(resDir, d, "splash.png");
    if (!existsSync(p)) continue;
    const meta = await sharp(await readFile(p)).metadata();
    const w = meta.width || 480;
    const h = meta.height || 480;
    await sharp(Buffer.from(splashSvg(w, h))).png().toFile(p);
  }

  console.log("[gen-icons] android mipmap/splash обновлены");
} else {
  console.log("[gen-icons] android/res не найден — пропускаю Android-иконки");
}
