// Копирует ../frontend в ./www (webDir для Capacitor).
// Фронтенд — обычная статика без сборки, поэтому достаточно копирования.
import { cp, rm, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const mobileDir = path.resolve(here, "..");
const src = path.resolve(mobileDir, "..", "frontend");
const dest = path.resolve(mobileDir, "www");

await rm(dest, { recursive: true, force: true });
await mkdir(dest, { recursive: true });
await cp(src, dest, { recursive: true });

console.log(`[copy-web] ${src} -> ${dest}`);
