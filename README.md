# ДивКэш (ранее Snowball Personal)

Учёт инвестиций с Т-Инвестиций: портфели, forward yield, XIRR, календарь выплат,
калькулятор капитала, ручной учёт накопительных счетов/вкладов, личный бюджет
(доходы/расходы, месячные лимиты, отчёты) и импорт PDF-выписок банков (вклад → «Вклады»,
переводы другим людям/от них из этой выписки → ещё и «Бюджет», карта/счёт → «Бюджет»,
с дедупликацией). Проект — **только
Android-приложение**: всё считается на телефоне (IndexedDB + JS-аналитика в
`frontend/js/core/`), сервера нет.

Серверная (FastAPI/PostgreSQL) версия удалена — она осталась в истории git. Данные
переносятся между устройствами через бэкап: «Настройки → Сохранить бэкап» /
«Загрузить бэкап» (формат — дамп `/api/export`, пример: `mobile/testdata/export-sample.json`).

## Структура

- `frontend/` — статический SPA без сборки (UI — `app.js`, `index.html`, `style.css`);
  модули `frontend/js/core/` — аналитика, локальный `api/*` поверх IndexedDB, синк с
  API Т-Инвестиций. Этот каталог копируется в `mobile/www` при сборке приложения.
- `mobile/` — Capacitor-проект «ДивКэш» (`ru.alexzah.divcash`): нативный Android-проект,
  иконки, тесты, генератор фикстуры, см. [`mobile/README.md`](mobile/README.md).
- `.github/workflows/android.yml` — CI: `npm test` → `npm run sync` → Gradle
  `assembleRelease`, APK в артефактах запуска.

## Тесты

```bash
cd mobile
npm ci
npm test        # golden-сверка JS-аналитики + тест синка + тесты импорта выписок
npm run fixture # пересчитать эталон в testdata/export-sample.json (осознанно, с коммитом)
```
