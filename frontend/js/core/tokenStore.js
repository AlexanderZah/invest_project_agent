// Хранение токена Т-Инвестиций и настроек на устройстве.
//
// Native (Capacitor): Capacitor Preferences (Android SharedPreferences,
// приватная для приложения область). В M4 токен переедет в Android Keystore
// через собственный плагин SecureStorage; API этого модуля не изменится.
// Браузер (PWA): localStorage.

const TOKEN_KEY = "divcash_tinkoff_token";
const TOKEN_TAIL_KEY = "divcash_tinkoff_token_tail";

function isNative() {
  const cap = typeof window !== "undefined" ? window.Capacitor : null;
  return !!(cap && typeof cap.isNativePlatform === "function" && cap.isNativePlatform());
}

function nativeCall(plugin, method, options) {
  return window.Capacitor.nativePromise(plugin, method, options);
}

async function prefGet(key) {
  try {
    const res = await nativeCall("Preferences", "get", { key });
    return res && typeof res.value === "string" ? res.value : "";
  } catch (e) {
    return "";
  }
}

async function prefSet(key, value) {
  try {
    await nativeCall("Preferences", "set", { key, value });
  } catch (e) {
    // ignore
  }
}

async function prefRemove(key) {
  try {
    await nativeCall("Preferences", "remove", { key });
  } catch (e) {
    // ignore
  }
}

export async function getToken() {
  if (isNative()) return prefGet(TOKEN_KEY);
  try {
    return localStorage.getItem(TOKEN_KEY) || "";
  } catch (e) {
    return "";
  }
}

export async function setToken(token) {
  const value = String(token || "").trim();
  if (isNative()) {
    await prefSet(TOKEN_KEY, value);
    await prefSet(TOKEN_TAIL_KEY, value ? value.slice(-4) : "");
  } else {
    try {
      localStorage.setItem(TOKEN_KEY, value);
      localStorage.setItem(TOKEN_TAIL_KEY, value ? value.slice(-4) : "");
    } catch (e) {
      // ignore
    }
  }
}

export async function clearToken() {
  if (isNative()) {
    await prefRemove(TOKEN_KEY);
    await prefRemove(TOKEN_TAIL_KEY);
  } else {
    try {
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(TOKEN_TAIL_KEY);
    } catch (e) {
      // ignore
    }
  }
}

/** Последние 4 символа токена — чтобы показать в UI, что токен сохранён. */
export async function getTokenTail() {
  if (isNative()) return prefGet(TOKEN_TAIL_KEY);
  try {
    return localStorage.getItem(TOKEN_TAIL_KEY) || "";
  } catch (e) {
    return "";
  }
}
