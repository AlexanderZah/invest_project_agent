// Резервная копия данных «ДивКэш».
// На устройстве: файл пишется в кэш приложения и отдаётся через системное
// «Поделиться» (сохранить в Файлы/Диск/отправить себе).
// В браузере: обычное скачивание.
// Импорт: выбор файла через <input type="file"> (работает и в WebView).

import { exportBackup, importBackup } from "./local-api.js";

function isNative() {
  const cap = typeof window !== "undefined" ? window.Capacitor : null;
  return !!(cap && typeof cap.isNativePlatform === "function" && cap.isNativePlatform());
}

export function backupFileName(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `divcash-backup-${y}${m}${d}.json`;
}

export async function downloadBackup() {
  const backup = await exportBackup();
  const json = JSON.stringify(backup);
  const name = backupFileName();

  if (isNative()) {
    const res = await window.Capacitor.nativePromise("Filesystem", "writeFile", {
      path: name,
      data: json,
      directory: "CACHE",
      encoding: "utf8",
    });
    await window.Capacitor.nativePromise("Share", "share", {
      title: "Бэкап ДивКэш",
      dialogTitle: "Сохранить бэкап",
      url: res.uri,
    });
    return { name, uri: res.uri };
  }

  const blob = new Blob([json], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  return { name };
}

export async function restoreBackupFromFile(file) {
  const text = await file.text();
  if (!text || !text.trim()) throw new Error("пустой файл");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error("файл не является JSON-бэкапом");
  }
  if (!parsed || typeof parsed !== "object" || !parsed.data) {
    throw new Error("не похоже на бэкап «ДивКэш» (нет секции data)");
  }
  return importBackup(parsed);
}
