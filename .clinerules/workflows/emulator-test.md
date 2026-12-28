# Проверка на эмуляторе Android (Windows + WSL)

Сценарий локальной сборки, установки и проверки «ДивКэш» на эмуляторе. Работай из корня
`/home/alexzah/invest_project_agent` в WSL. Подробности — `mobile/README.md`.

## Окружение

```bash
ADB=/mnt/d/Android/Sdk/platform-tools/adb.exe
$ADB devices                       # ожидается: emulator-5554  device
```

Если эмулятора нет: `cmd.exe /c 'D:\Android\start-emu.bat'` (headless) или
`D:\Android\start-emu-window.bat` (с окном), затем:

```bash
$ADB wait-for-device
$ADB shell getprop sys.boot_completed   # ждать 1
```

Эмулятор: Android 16, WebView 133, AVD `divcash` (Pixel 6, 1080×2400). Android SDK/JDK лежат в
`D:\Android` (`Sdk`, `jdk\jdk-21.0.13.1+2`), из WSL это `/mnt/d/Android/...`, а Windows-программам
передавать пути `D:\...`.

## Быстрый цикл сборки и запуска

```bash
cmd.exe /c 'D:\Android\divcash-loop.bat'
```

Скрипт (~15–20 с) делает: `npm run sync` (frontend → `mobile/www` + `cap sync android`), rsync
`mobile/android/` в `D:\Android\build\android`, Gradle `assembleRelease`, `adb install -r` и
запуск `ru.alexzah.divcash/.MainActivity`. Локальный APK после сборки:
`D:\Android\build\android\app\build\outputs\apk\release\app-release.apk`.

Установить готовый релизный APK:

```bash
$ADB install -r 'D:\Android\dl\divcash-X.Y.Z.apk'
$ADB shell am start -n ru.alexzah.divcash/.MainActivity
```

Обновление поверх предыдущей версии сохраняет данные и токен; `adb uninstall` стирает
IndexedDB (делать только осознанно).

## Что проверить

```bash
# версия установленного приложения
$ADB shell dumpsys package ru.alexzah.divcash | grep -E 'versionName|versionCode'
# скриншот
$ADB exec-out screencap -p > /tmp/divcash-shot.png
# ошибки/логи
$ADB logcat -d | grep -iE 'divcash|Capacitor' | tail -50
# напоминания о выплатах (должны быть будильники divcash)
$ADB shell dumpsys alarm | grep divcash
# положить пример бэкапа для импорта через «Настройки → Загрузить бэкап»
$ADB push mobile/testdata/export-sample.json /sdcard/Download/export-sample.json
```

- Фейковый токен Т-Инвестиций возвращает настоящий HTTP 401 — это нормально и подтверждает,
  что TLS/доверие НУЦ работают.
- Фоновой синхронизации нет: данные обновляются кнопкой «Обновить».
- WebView 133 (< 140): системные отступы применяются нативно, полоса под статус-баром
  заливается `windowBackground`; в шапке/навигации проверять, что ничего не заезжает под
  статус-бар и панель жестов.
- Проверить основные экраны: дашборд (стоимость, переключатель «За сегодня / За всё время»,
  ключевые показатели, «Ближайшие выплаты»), онбординг/настройки (включая автосинхронизацию:
  интервал N минут, статус), портфели (переименование, тип, удаление и возврат),
  «Инструменты» (цветное изменение за сегодня у каждого инструмента, чипы портфелей и
  фильтр по типу, поиск, кольцевая диаграмма и порог «Мелкие», карточка с YoC),
  «Вклады» (ручной счёт/вклад, пополнение/снятие, начисление по дням, выплата в конце
  месяца, капитализация), календарь, калькулятор (сложный процент по графику выплат,
  эффективная ставка, цель по доходу, сравнение с вкладом), бэкап.

## Завершение

```bash
$ADB emu kill
```

В отчёте указать: что собрано/установлено, версию, что проверено на эмуляторе, какие
скриншоты сняты, есть ли ошибки в logcat.
