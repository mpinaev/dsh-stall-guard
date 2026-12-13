---
sources:
  - index.js
---

# Хост-половина

`index.js` — серверная половина плагина `dsh-stall-guard`. Ставит гейт на
конвейер инструментов, считает отказы и отдаёт бейджу состояние проверки.
Модель не вызывает, аргументы вызова не меняет, в сеть не ходит.

## Подключение

- `name = 'stall-guard'`, `inject = ['tools']`: без сервиса инструментов плагин
  не загружается, а не падает наполовину.
- `apply(ctx, config)` принимает `enabled` (заводское состояние, по умолчанию
  включено) и `stateFile` (путь файла выбора).
- Веб-хост не обязателен: сервис `webServer` берётся через `ctx.get`, а если
  его ещё нет — через `ctx.inject(['webServer'], …)`. В headless-сборке гейт
  работает, роутов и панели нет.

## Гейт

`ctx.tools.guard(callback)` — монотонный гейт после слушателей
`tools/pre-execute` и перед телом инструмента. Вернувшаяся строка — отказ,
видимый модели в том же шаге; `undefined` — вызов проходит. Другой слушатель
отказ не отменит.

- `bash` и `pwsh` — `commandVerdict(args.command)`: срок `timeout` больше 30 с,
  сумма пауз `sleep` больше 5 с, сумма сроков и пауз больше 30 с.
- `job_output` — `wait: true` и `timeout_ms` больше 15000.
- `wait_agent` — `timeout_ms` больше 15000.
- Выключенная проверка не считает и не отклоняет: гейт сразу возвращает
  `undefined`.

Чистые функции экспортируются для тестов и `node -e`: `parseDuration`,
`inspectCommand`, `inspectJobOutput`, `inspectWaitAgent`; пороги —
`SLEEP_LIMIT_SECONDS`, `TIMEOUT_LIMIT_SECONDS`, `TOTAL_WAIT_LIMIT_SECONDS`.

## Состояние

- Включённость: файл `<DSH_HOME>/cache/stall-guard/state.json` (поле `enabled`)
  главнее конфига; файла нет — работает `enabled` из конфига.
- Переключение пишет файл; ошибка записи состояние в памяти не отменяет.
- Счётчики по видам отказа — в памяти процесса с момента старта.

## HTTP

Префикс `/stall-guard`, регистрация через `ctx.effect` (выгрузка снимает роут):

- `GET /stall-guard/api/state` — `{ ok, enabled, version, since, rejected,
  counts, thresholds }`.
- `POST /stall-guard/api/enabled` — тело `{ enabled: boolean }`, пишет файл,
  возвращает снимок.
- `POST /stall-guard/api/reset` — обнуляет счётчики.
- Все роуты требуют заголовок `x-dsh-stall-guard: 1` и свой `Origin`; иначе
  403. Чужой метод — 405, битое тело — 400, неизвестный путь — 404.
