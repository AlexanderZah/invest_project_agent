# Релиз vX.Y.Z

Пошаговый сценарий публикации Android-релиза «ДивКэш» на GitHub. Работай из корня
`/home/alexzah/invest_project_agent` в WSL. `gh` не установлен — только `git`, `curl`, `node`,
`jq`, `python3`. Если пользователь не назвал версию, возьми текущую из
`mobile/android/app/build.gradle` (`versionName`) и предложи следующую; `versionCode` = текущий + 1.

## 1. Версия, тесты, коммит

1. Проверь `git status` — не должно быть неожиданных файлов; `.env`, `mobile/www`,
   `node_modules` в коммит не попадают.
2. Найди все места с текущей версией:
   ```bash
   grep -n '0\.1\.5' mobile/android/app/build.gradle mobile/package.json \
     mobile/package-lock.json mobile/README.md
   ```
   Обнови `versionCode` (+1) и `versionName` в `build.gradle`, `version` в `mobile/package.json`
   и в `mobile/package-lock.json` (корень и `packages[""]`), версию и упоминание APK в
   `mobile/README.md`.
3. Прогони тесты: `cd mobile && npm test` (verify-analytics + test-sync). Красный тест — стоп,
   релиз не делаем.
4. Закоммить по-русски в стиле прошлых коммитов, например:
   `...; vX.Y.Z (versionCode N)`, и отправь: `git push origin main`. Без force-push.

## 2. Дождаться CI

```bash
SHA=$(git rev-parse HEAD)
TOKEN=$(sed -E 's#.*//[^:]+:([^@]+)@.*#\1#' ~/.git-credentials)   # не печатать!
curl -s -H "Authorization: Bearer $TOKEN" \
  "https://api.github.com/repos/AlexanderZah/invest_project_agent/actions/runs?head_sha=$SHA" \
  > /tmp/run_poll.json
jq -r '.workflow_runs[0] | "\(.id) \(.status) \(.conclusion)"' /tmp/run_poll.json
```

- Запуск обычно появляется через несколько секунд и идёт 2–4 минуты. Опрашивай в фоне/цикле
  с паузой 10–15 с, вывод пиши в `/tmp/ci_wait.log` и читай файл (интеграция терминала может
  не сообщать завершение).
- Ждём `completed success`. Если `failure`: посмотреть `.../actions/runs/<run_id>/jobs` и логи,
  сообщить ошибку, релиз не создавать.

## 3. Скачать и проверить APK

```bash
RUN_ID=<id из шага 2>
curl -s -H "Authorization: Bearer $TOKEN" \
  "https://api.github.com/repos/AlexanderZah/invest_project_agent/actions/runs/$RUN_ID/artifacts" \
  > /tmp/artifacts.json
ART_ID=$(jq -r '.artifacts[0].id' /tmp/artifacts.json)   # имя divcash-apk-<sha>
# Ссылка на скачивание — именно /actions/artifacts/<id>/zip; редирект на Azure:
curl -sL -H "Authorization: Bearer $TOKEN" -o /tmp/divcash_art.zip \
  "https://api.github.com/repos/AlexanderZah/invest_project_agent/actions/artifacts/$ART_ID/zip"
rm -rf /tmp/divcash_art && mkdir -p /tmp/divcash_art
python3 -m zipfile -e /tmp/divcash_art.zip /tmp/divcash_art   # unzip не установлен
ls -la /tmp/divcash_art                                       # divcash-<sha7>.apk и divcash-latest.apk
cp /tmp/divcash_art/divcash-latest.apk /mnt/d/Android/dl/divcash-X.Y.Z.apk
```

Проверка версии и хеша:

```bash
/mnt/d/Android/Sdk/build-tools/36.0.0/aapt.exe dump badging 'D:\Android\dl\divcash-X.Y.Z.apk' | head -2
sha256sum /tmp/divcash_art/divcash-latest.apk /mnt/d/Android/dl/divcash-X.Y.Z.apk
```

Ожидается `package: name='ru.alexzah.divcash' versionCode='N' versionName='X.Y.Z'` и одинаковый
SHA-256. Если `aapt.exe` пишет «Asset path ... is neither a directory nor file» — передан путь
`/mnt/...`; из WSL Windows-программам нужен путь `D:\...`.

## 4. Создать GitHub Release

Тело релиза сохрани в `/tmp/release_body.md` в стиле прошлых релизов:

```md
<Краткая сводка одной строкой>.

- <Изменение 1>.
- <Изменение 2>.
- versionCode N / versionName X.Y.Z (ставится поверх 0.1.0–X.Y.<предыдущая>).

Установка: скачать APK, разрешить установку из неизвестных источников, обновить поверх установленной версии (данные и токен сохраняются).
```

Создание релиза (важно: `target_commitish` — полный 40-символьный SHA):

```bash
SHA=$(git rev-parse HEAD) node -e "
const fs=require('fs');
fs.writeFileSync('/tmp/release_payload.json', JSON.stringify({
  tag_name: 'vX.Y.Z',
  target_commitish: process.env.SHA,
  name: 'ДивКэш X.Y.Z',
  body: fs.readFileSync('/tmp/release_body.md','utf8'),
  draft: false, prerelease: false
}));"
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  --data-binary @/tmp/release_payload.json \
  https://api.github.com/repos/AlexanderZah/invest_project_agent/releases > /tmp/release_created.json
REL_ID=$(jq -r '.id' /tmp/release_created.json)
```

Загрузка ассета (отдельный хост `uploads.github.com`):

```bash
curl -s -X POST -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/vnd.android.package-archive' \
  --data-binary @/mnt/d/Android/dl/divcash-X.Y.Z.apk \
  "https://uploads.github.com/repos/AlexanderZah/invest_project_agent/releases/$REL_ID/assets?name=divcash-X.Y.Z.apk" \
  > /tmp/asset_upload.json
jq -r '"\(.name) \(.size) \(.state) \(.browser_download_url)"' /tmp/asset_upload.json   # state=uploaded
```

## 5. Проверка и отчёт

```bash
curl -s https://api.github.com/repos/AlexanderZah/invest_project_agent/releases/tags/vX.Y.Z \
  > /tmp/rel_final.json
curl -s https://api.github.com/repos/AlexanderZah/invest_project_agent/git/ref/tags/vX.Y.Z
curl -sL -o /tmp/rel_asset.apk \
  https://github.com/AlexanderZah/invest_project_agent/releases/download/vX.Y.Z/divcash-X.Y.Z.apk
sha256sum /tmp/rel_asset.apk /mnt/d/Android/dl/divcash-X.Y.Z.apk
git status --short && git log --oneline -1
```

Убедись, что тег указывает на коммит релиза, ассет скачивается анонимно и хеш совпадает.
В отчёте пользователю: ссылка на релиз, прямая ссылка на APK, версия/versionCode, SHA-256,
номер CI-запуска, путь `D:\Android\dl\divcash-X.Y.Z.apk`. Токен и содержимое
`~/.git-credentials` не выводить.
