# AGENTS.md

Правила для coding-агентов (Cline, Claude Code, Codex, Cursor, Copilot, Gemini CLI и др.),
работающих в этом репозитории. Людям начинать с [README.md](README.md) и
[mobile/README.md](mobile/README.md): этот файл кратко повторяет их правила и даёт агенту то,
что важно не сломать. Детали сборки, эмулятора и архитектуры — в README.

## Проект

- «ДивКэш» — **только Android-приложение** для учёта инвестиций с Т-Инвестиций: портфели,
  forward yield, XIRR, календарь выплат, калькулятор капитала, напоминания, бэкап.
- Всё считается на телефоне: Capacitor 9 + статический JS (`frontend/`) + IndexedDB.
  Сервера, бэкенда и облака нет — FastAPI/PostgreSQL удалены и остались только в истории git.
- Пакет `ru.alexzah.divcash`, minSdk 26 (Android 8.0+), target/compile SDK 37.
- Текущая версия: `0.1.12` (`versionCode 13`). При релизе версия поднимается в
  `mobile/android/app/build.gradle` (`versionCode` + 1, `versionName`), `mobile/package.json`,
  `mobile/package-lock.json` и `mobile/README.md`.

## Карта репозитория

| Путь | Что это |
| --- | --- |
| `frontend/` | Статический SPA без сборки: `app.js` (весь UI одним файлом), `index.html`, `style.css`, `js/core/*` — аналитика, локальный `api/*` поверх IndexedDB, синк с Т-Инвестиций, бэкап, напоминания. Копируется в `mobile/www` при `npm run sync` (`www` в git не хранится). |
| `mobile/` | Capacitor-проект: `android/` (нативный Android), `capacitor.config.json`, `scripts/` (copy-web, тесты, фикстура, иконки), `testdata/export-sample.json` — синтетический дамп + golden-эталон `reference`. |
| `.github/workflows/android.yml` | CI: Node 24 → `npm ci` → `npm test` → `npm run sync` → JDK 21 → `gradlew assembleRelease`; APK в артефактах запуска на 30 дней. |
| `README.md`, `mobile/README.md` | Документация для людей: структура, сборка, установка, эмулятор, особенности Android. |

## Команды

```bash
cd mobile
npm ci
npm test          # verify-analytics (golden) + test-sync (интеграционный)
npm run sync      # frontend -> mobile/www + cap sync android
npm run fixture   # ПЕРЕСЧИТАТЬ эталон reference в testdata/export-sample.json (осознанно!)
```

- Локальная сборка APK (нужны JDK 21 и Android SDK): `cd mobile && npm run sync && cd android &&
  ./gradlew --no-daemon assembleRelease`; APK —
  `mobile/android/app/build/outputs/apk/release/app-release.apk`.
- На рабочем ПК (Windows + WSL) быстрый цикл ~15–20 с:
  `cmd.exe /c 'D:\Android\divcash-loop.bat'` (sync → rsync `android/` в
  `D:\Android\build\android` → Gradle → install → launch). ADB:
  `/mnt/d/Android/Sdk/platform-tools/adb.exe`, эмулятор `divcash` (`emulator-5554`).
  Подробности и команды — в `mobile/README.md` → «Эмулятор Android».
- APK прошлых релизов лежат в `D:\Android\dl\divcash-X.Y.Z.apk` и в GitHub Releases.
- Прогон аналитики на реальных данных: `node mobile/scripts/make-fixture.mjs backup.json &&
  node mobile/scripts/verify-analytics.mjs backup.json` (см. `mobile/README.md`).

## Жёсткие правила

### Архитектура и фронтенд

- Не возвращать сервер/бэкенд/облако. Единственная сеть — API Т-Инвестиций через
  `frontend/js/core/tinkoff.js`; всё остальное локально на устройстве.
- `frontend/` остаётся статикой без сборщиков и фреймворков; ES-модули (`frontend/package.json`
  с `"type": "module"` нужен для импорта в Node-тестах). Никаких CDN и внешних шрифтов/скриптов.
- UI и документация — по-русски. Тема тёмная: фон `#0f172a`, акцент `#38bdf8`; не вводить
  новый визуальный стиль без необходимости. `app.js` — один файл, транспорт `api()` и контракты
  `js/core/local-api.js` переиспользовать, а не дублировать.
- Данные хранятся в IndexedDB; формат бэкапа — дамп в стиле `GET /api/export`
  (`data` в `testdata/export-sample.json`). Менять формат только с обратной совместимостью
  (старые бэкапы должны импортироваться).
- Нижняя панель вкладок динамическая: список вкладок — `ALL_TABS` в `app.js`, панель
  рисует `renderTabs()` (основные + «Ещё»), набор основных — в `localStorage` `main-tabs`
  (по умолчанию обзор, бумаги, вклады, бюджет, кэшбэк). Разметка `#tabs-nav` в
  `index.html` пустая — не возвращать статичные кнопки вкладок.
- «Получено процентов» по вкладам считается из операций (выписки/ручные), а не только из
  модели по ставке; проценты удалённых закрытых вкладов остаются в индексе `statement_ops`
  (дедупликация по `external_id`) — не удалять его строки при удалении счёта.
- График «Стоимость портфеля» в «Брокере» — `computePortfolioValueHistory` (позиции из
  `trades`, цены из кэша дневных свечей `price_candles`, облигации — % номинала ×
  `face_value`); если свечей нет — откат на снапшоты (`computeBrokerValueHistory`).
  Свечи качает `syncPriceHistory` в `sync.js` только по недостающим датам (сеть, токен).

### Аналитика и тесты

- Любое изменение аналитики (`analytics.js`, `local-api.js`, `sync.js`) — только с зелёным
  `npm test` в `mobile/`.
- `testdata/export-sample.json`: секция `data` заморожена. Секцию `reference` руками не править —
  только `npm run fixture` и осознанный коммит с объяснением, почему эталон изменился.
  `verify-analytics.mjs` — golden-тест с допуском 0.01; `test-sync.mjs` — полный цикл синка и
  операций с портфелями/инструментами.
- Даты в тестах берутся из фикстуры/`--today=`, не из системных часов; не ломать
  воспроизводимость.

### Android и безопасность

- Подпись: `mobile/android/app/divcash-release.keystore` (PKCS12, пароли в `build.gradle`).
  Ключ лежит в репозитории намеренно — не удалять, не перегенерировать и не менять пароли:
  новые APK должны ставиться поверх старых без потери данных.
- `minSdk 26`, `target/compileSdk 37`, R8/minify выключен намеренно. Не менять без явной задачи.
- TLS: `res/xml/network_security_config.xml` + `res/raw/russian_trusted_ca_bundle.pem` доверяют
  сертификату НУЦ **только** для `tbank.ru`. Не расширять список доменов и не отключать проверку.
- Напоминания: в манифесте обязателен `USE_EXACT_ALARM` (без него на Android 14+
  `SCHEDULE_EXACT_ALARM` запрещён и будильники молча не ставятся). Планируются 30 ближайших
  выплат на 10:00; фоновой синхронизации нет — только по кнопке «Обновить».
- Edge-to-edge/safe-area: в `capacitor.config.json` плагин `SystemBars` (`insetsHandling: "css"`,
  `style: "DARK"`); в `frontend/style.css` переменные `--sat/--sab/--sal/--sar`. У шапки
  `padding-top: calc(10px + var(--sat))` — не перебивать шорткатом `padding`.
- Плагины Capacitor уже подключены: Preferences, LocalNotifications, Filesystem, Share.
  Новые зависимости/плагины — только при необходимости, с обновлением `package.json`,
  `package-lock.json`, `npm run sync` и Android-проекта.

### Секреты, git и релиз

- Никогда не печатать и не коммитить секреты: `.env` (лежит локально, в `.gitignore`), токены,
  `~/.git-credentials`. Токен Т-Инвестиций хранится только на устройстве.
- GitHub PAT для push/API лежит в `~/.git-credentials` (`credential.helper=store`). Для API
  извлекать в переменную `TOKEN=$(sed -E 's#.*//[^:]+:([^@]+)@.*#\1#' ~/.git-credentials)` и
  передавать заголовком, не выводя в лог. `gh` на машине нет.
- Ветка `main`; без force-push и переписывания истории. Коммиты — по-русски, в стиле текущих:
  что сделано + версия/versionCode, если это релиз. Перед релизом CI должен быть зелёным.
- Не коммитить `mobile/node_modules`, `mobile/www`, `build/`, APK и прочие артефакты сборки.
- Документацию обновлять вместе с поведением/версией: `README.md` и `mobile/README.md`
  (в `mobile/README.md` — версия, разделы про портфели/инструменты, команды, эмулятор).

## Релиз vX.Y.Z

Полный пошаговый сценарий — в `.clinerules/workflows/release.md`. Кратко:

1. Поднять `versionCode` (+1) и `versionName` в `mobile/android/app/build.gradle`, версию в
   `mobile/package.json`, `mobile/package-lock.json`, `mobile/README.md`.
2. `cd mobile && npm test` — зелёный.
3. Коммит по-русски, `git push origin main`.
4. Дождаться успешного CI-запуска для нового SHA (`/actions/runs?head_sha=<sha>`; ~2–4 мин).
5. Скачать артефакт через API `/actions/artifacts/<id>/zip` (редирект на Azure: `curl -L` с
   заголовком или снять Authorization при редиректе), распаковать `python3 -m zipfile`
   (`unzip` нет): `divcash-<sha7>.apk` и `divcash-latest.apk`.
6. Проверить `aapt.exe dump badging 'D:\Android\dl\divcash-X.Y.Z.apk'` (`versionCode`,
   `versionName`; из WSL передавать Windows-путь), скопировать APK в
   `D:\Android\dl\divcash-X.Y.Z.apk`.
7. Создать GitHub Release через REST API: `tag_name: vX.Y.Z`, `target_commitish` — полный
   40-символьный SHA, `name: «ДивКэш X.Y.Z»`, тело в стиле прошлых релизов (сводка + список
   изменений + строка `versionCode N / versionName X.Y.Z (ставится поверх ...)` + «Установка: …»),
   затем загрузить ассет `divcash-X.Y.Z.apk` на `uploads.github.com`.
8. Проверить релиз/тег и SHA-256 ассета; сообщить ссылки на релиз и APK.

## Если что-то непонятно

Сначала прочитать `README.md`, `mobile/README.md` и `git log`; если после этого остаются
варианты, влияющие на данные пользователя, ключи подписи, безопасность или релиз — спросить,
а не угадывать.