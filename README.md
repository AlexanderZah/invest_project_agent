# ДивКэш (ранее Snowball Personal)

Учёт инвестиций с Т-Инвестиций: портфели, forward yield, XIRR, календарь выплат,
калькулятор капитала. В репозитории два варианта работы:

| Вариант | Где считается | Как запустить |
|---|---|---|
| **Сервер (PWA)** | FastAPI + PostgreSQL + APScheduler (`backend/`), фронтенд — `frontend/` | `docker compose up -d` (см. `.env.example`) |
| **Android-приложение «ДивКэш»** | Всё на телефоне: IndexedDB + JS-порт аналитики (`frontend/js/core/`), без сервера | APK из GitHub Actions, см. [`mobile/README.md`](mobile/README.md) |

Серверная версия остаётся как справочная реализация (`backend/app/analytics.py` — эталон,
с которым сверяется JS-порт) и как источник экспорта истории: `GET /api/export` отдаёт
полный дамп БД (+ эталонные расчёты), который можно импортировать в приложение через
«Настройки → Загрузить бэкап».

## Структура

- `backend/` — FastAPI, SQLAlchemy-модели, синхронизация с API Т-Инвестиций, аналитика.
- `frontend/` — статический SPA (без сборки); модули `frontend/js/core/` работают и в
  браузере, и в Android-приложении.
- `mobile/` — Capacitor-проект «ДивКэш» (`ru.alexzah.divcash`), иконки, тесты, CI.
- `.github/workflows/android.yml` — сборка APK (Node 24, JDK 21, Gradle, тесты аналитики).
- `tables.sql` — схема БД серверной версии.
- `certs/` — сертификаты НУЦ Минцифры (в репозиторий не коммитятся; копия корневого
  бандла для Android лежит в `mobile/android/app/src/main/res/raw/`).
