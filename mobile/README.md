# «ДивКэш» — локальное Android-приложение

Приложение для учёта инвестиций, работающее **полностью на телефоне**: без сервера,
без облака. Данные берутся напрямую с API Т-Инвестиций (токен только для чтения)
и хранятся в IndexedDB внутри WebView.

- Идентификатор: `ru.alexzah.divcash`
- Версия: 0.1.3 (`versionCode 4`)
- Иконка: тёмный фон `#0f172a`, акцент `#38bdf8`, монета с ₽
- minSdk 26 (Android 8.0+), target/compile SDK 37

## Как собрать APK (GitHub Actions)

1. Запушьте изменения в `main` (или запустите workflow вручную: Actions → «Android APK (ДивКэш)» → Run workflow).
2. Workflow `.github/workflows/android.yml`:
   - Node 24 → `npm ci` → `npm test` (проверка JS-аналитики против эталона Python и
     интеграционный тест синхронизации) → `npm run sync` → JDK 21 → Gradle `assembleRelease`.
3. Скачайте APK из артефактов запуска: `divcash-latest.apk` (или `divcash-<sha>.apk`).

Локальная сборка (нужен Android SDK + JDK 21):

```bash
cd mobile
npm ci
npm run sync
cd android && ./gradlew assembleRelease
# APK: mobile/android/app/build/outputs/apk/release/app-release.apk
```

## Эмулятор Android для автотестов (Windows + WSL)

На рабочем ПК SDK установлен на `D:\Android`:

- JDK 21: `D:\Android\jdk\jdk-21.0.13.1+2`
- Android SDK: `D:\Android\Sdk` (cmdline-tools, platform-tools, emulator,
  `system-images;android-36;google_apis;x86_64`)
- AVD `divcash` (Pixel 6, 1080×2400, 2 ГБ RAM): `D:\Android\avd`
- Ускорение: WHPX (`HypervisorPlatform`), `emulator -accel-check` → «WHPX is installed and usable»

```bash
cmd.exe /c 'D:\Android\start-emu.bat'   # headless: -no-window -gpu swiftshader_indirect -no-snapshot
ADB=/mnt/d/Android/Sdk/platform-tools/adb.exe
$ADB wait-for-device; $ADB shell getprop sys.boot_completed     # ждать 1
$ADB install -r 'D:\Android\dl\divcash-0.1.3.apk'              # APK берутся из релизов/артефактов CI
$ADB shell am start -n ru.alexzah.divcash/.MainActivity
$ADB exec-out screencap -p > shot.png
$ADB shell dumpsys alarm | grep divcash                         # напоминания о выплатах
$ADB emu kill                                                   # остановить
```

Особенности эмулятора: WebView 133 (< 140) → системные отступы применяются нативно
(полоса под статус-баром заливается `windowBackground` = `divcash_panel`); сеть до API
Т-Инвестиций есть — фейковый токен возвращает настоящий HTTP 401 (проверка TLS и доверия
НУЦ). Импорт бэкапа удобно проверять файлом `testdata/export-sample.json`, положенным
в `/sdcard/Download`.

## Установка на телефон

1. Скачайте `divcash-latest.apk` на Samsung.
2. Откройте файл; разрешите установку из этого источника (Samsung Internet / Файлы →
   «Установка неизвестных приложений» → разрешить для приложения, из которого открываете).
3. Запустите «ДивКэш», вставьте токен Т-Инвестиций (только для чтения: Т-Инвестиции →
   Настройки → API → выпустить токен с правом чтения).
4. Нажмите «Сохранить и загрузить портфель» — приложение само синхронизируется.

Обновления: следующие APK подписаны **тем же ключом** (`android/app/divcash-release.keystore`),
поэтому устанавливаются поверх предыдущей версии без потери данных. Ключ лежит в
репозитории намеренно (это личная sideload-сборка; токен хранится только на устройстве).
Номер версии при обновлении поднимайте в `android/app/build.gradle` (`versionCode`/`versionName`).

## Что внутри

```
frontend/
  app.js                      — UI (один файл, без сборки), транспорт api()
  js/core/
    db.js                     — IndexedDB (схема = таблицы бэкенда)
    store.js                  — in-memory снимок для аналитики
    analytics.js              — порт backend/app/analytics.py 1:1
    local-api.js              — локальный /api/* (те же контракты, что у FastAPI)
    tinkoff.js                — REST-клиент Т-Инвестиций (fetch + ретраи)
    sync.js                   — синхронизация: портфели, выплаты, операции, снапшоты
    tokenStore.js             — токен: Capacitor Preferences / localStorage
    notifications.js          — локальные напоминания о выплатах (LocalNotifications)
    backup.js                 — экспорт/импорт бэкапа (Filesystem + Share)
    dates.js                  — утилиты дат
mobile/
  capacitor.config.json       — appId, appName, webDir=www
  scripts/copy-web.mjs        — копирует ../frontend в ./www (npm run build:web)
  scripts/gen-icons.mjs       — генерация иконок/сплэшей (sharp)
  scripts/verify-analytics.mjs— сверка JS-аналитики с эталоном Python (допуск 0.01)
  scripts/test-sync.mjs       — интеграционный тест синхронизации (fake-indexeddb + мок API)
  scripts/make-fixture.py     — генератор синтетического дампа /api/export (dev)
  testdata/export-sample.json — синтетический дамп + эталон для тестов
  android/                    — нативный проект (Capacitor)
```

### Особенности Android-сборки

- `app/src/main/res/xml/network_security_config.xml` + `res/raw/russian_trusted_ca_bundle.pem`:
  API Т-Инвестиций (`invest-public-api.tbank.ru`) подписан сертификатом «Русского
  доверенного корня» (Минцифры), которого нет в системном хранилище Android.
  Доверие добавлено точечно — только для домена `tbank.ru`; остальной трафик проверяется обычно.
- `MainActivity` — стандартный `BridgeActivity`; плагины: Preferences, LocalNotifications,
  Filesystem, Share.
- Уведомления: после каждой синхронизации планируются напоминания на 30 ближайших
  купонов/дивидендов (10:00 дня выплаты). Фоновой синхронизации нет — данные обновляются
  по кнопке «Обновить». В манифесте объявлен `USE_EXACT_ALARM`: без него на Android 14+
  `SCHEDULE_EXACT_ALARM` по умолчанию запрещён и точные будильники не ставятся (ошибка
  проглатывается, напоминаний нет). `USE_EXACT_ALARM` выдаётся при установке без
  запроса. Проверка на эмуляторе: `adb shell dumpsys alarm | grep divcash`.
- Edge-to-edge и системные отступы: приложение рисует под статус-баром и панелью жестов
  (обязательно для targetSdk 35+). В `capacitor.config.json` включён плагин `SystemBars`
  с `insetsHandling: "css"` и `style: "DARK"` (светлые часы/иконки на тёмном фоне);
  он выставляет CSS-переменные `--safe-area-inset-*`. В `frontend/style.css` они сведены
  в `--sat/--sab/--sal/--sar` (с запасным `env(safe-area-inset-*, 0px)` для браузера и
  WebView 140+): шапка получает `padding-top: calc(10px + var(--sat))`, нижняя навигация и
  тосты — `var(--sab)`. При правках шапки не перебивайте `padding-top` шорткатом `padding`.

## Проверка корректности аналитики

`npm test` в `mobile/` прогоняет:

1. `verify-analytics.mjs` — берёт JSON в формате `GET /api/export` бэкенда (таблицы +
   эталонные ответы Python) и сравнивает с JS-расчётами по всем аккаунтам и «всем»:
   summary, forward yield, XIRR, инструменты, календарь, история, пополнения, калькулятор.
2. `test-sync.mjs` — полный цикл: мок API Т-Инвестиций → синхронизация → аналитика →
   правки → бэкап → понятные ошибки без токена.

Чтобы проверить на **реальных** данных: на сервере с рабочей БД выполните
`curl -s http://localhost:8000/api/export > export-real.json`, затем
`node mobile/scripts/verify-analytics.mjs export-real.json`.

## Бэкап

IndexedDB стирается при удалении приложения. В «Настройках» есть «Сохранить бэкап»
(файл `divcash-backup-YYYYMMDD.json` через «Поделиться») и «Загрузить бэкап…».
Формат совместим с `GET /api/export` серверного бэкенда (секция `data`).
