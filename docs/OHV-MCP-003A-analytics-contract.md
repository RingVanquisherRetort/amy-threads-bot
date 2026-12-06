# OHV-MCP-003A — аналитическое ядро Охватыча: контракт

Версия контракта: `ohv.analytics.input/1` → `ohv.analytics.report/1`.
Код: `lib/analytics/` (`types.ts`, `time.ts`, `stats.ts`, `normalize.ts`, `report.ts`, `index.ts`). Тесты: `tests/analytics.test.cjs`.

## Что это и чем не является

Чистая функция `buildAnalyticsReport(input, options?) → AnalyticsReport`. Без I/O, без внешних зависимостей, без чтения времени и окружения, без состояния между вызовами. Не бросает исключений на плохих данных: возвращает отчёт со статусом и причинами.

Ядро **не** выбирает аккаунт, не знает про OAuth, Zernio, Threads API, Redis и очередь. Оно принимает уже авторизованные данные одного аккаунта. Серверную выборку и привязку аккаунта выполняет ChatGPT-сторона. Ядро не подключено ни к `app/api/mcp`, ни к другим маршрутам.

## Вход (`ohv.analytics.input/1`)

| Поле | Обязательно | Правило |
|---|---|---|
| `schema` | да | Ровно `ohv.analytics.input/1`. |
| `observedAt` | да | Момент, на который сняты метрики. ISO 8601 **с часовым поясом** (`Z` или `±hh:mm`). Строгий разбор: `2026-02-30…`, `…T24:00`, строки без пояса отклоняются. |
| `scope` | да | `{ platform: 'threads', accountRef }`. `accountRef` — непрозрачная строка `[A-Za-z0-9_\-:.]{1,128}`, уже выбранная сервером. |
| `sources[]` | нет* | `{ provider, dataset?, retrievedAt? }`. Метки задаёт вызывающая сторона, ядро не проверяет их по списку и не выводит сам. *Без источника отчёт получает статус `partial` (`source_missing`). |
| `windows.current` | да | `{ start, end, listingComplete? }`. Окно полуоткрытое: `start` включается, `end` — нет. Нужно `start < end`. |
| `windows.previous` | нет | Та же форма. Не задано — сравнение не запрашивается. |
| `posts[]` | да | Не более 10 000 записей. |

`listingComplete`: `true` — список постов окна получен целиком; `false` — усечён лимитом источника; `null`/не задано — неизвестно.

### Запись поста

| Поле | Правило |
|---|---|
| `id` | Строка `[A-Za-z0-9_\-:.]{1,128}`. Иначе пост отклоняется (`invalid_id`). |
| `publishedAt` | ISO 8601 с поясом. Пост, опубликованный позже `observedAt`, отклоняется. |
| `observedAt` | Необязательно. Когда прочитаны метрики этого поста (иначе — `observedAt` отчёта). Не раньше публикации и не позже `observedAt` отчёта. |
| `platform`, `accountRef` | Необязательно. Если заданы и не совпадают со `scope` — пост отклоняется (`scope_mismatch`). Защита от смешивания наборов. |
| `format`, `topic` | Необязательно. Метка вызывающей стороны: `^[\p{L}\p{N}][\p{L}\p{N} _\-./+&#]{0,63}$` после обрезки пробелов. Ядро не выводит категории и не переименовывает их. Некорректная метка = «без метки». |
| `metrics` | `{ views, likes, replies, reposts, shares }`. Каждое: целое `0 … 2^53−1` — **измерено** (0 — настоящий ноль); `null` или отсутствие — **недоступно**. Всё остальное (отрицательное, дробное, `NaN`, строка) заменяется на «недоступно» и считается в `intake.invalidMetricValues`. |

Свободный текст поста ядру не нужен и не передаётся. Лишние поля игнорируются и в отчёт не попадают.

**Обязанности адаптера (ChatGPT-сторона):**

1. Передавать накопленные к моменту наблюдения значения.
2. Для постов, у которых провайдер ещё не синхронизировал метрики, передавать `null`, а не `0` (как сейчас делает `analyticsLines`: `syncStatus !== 'synced'` → «недоступно»).
3. Явно сопоставлять имена провайдера с каноническими. Ядро не угадывает. В `zernio.ts` читаются `views`, `likes`, `comments`; `reposts` и `shares` там не читаются. В `weekly-insights.ts` используются `views, likes, replies, reposts, shares`. Соответствие `comments → replies` — решение адаптера.
4. Выставлять `listingComplete`. Старый путь `/analytics` запрашивает `limit=10` и режет до 10 строк: такой список нельзя помечать полным.

### Параметры (`options`, необязательны)

| Параметр | По умолчанию | Смысл |
|---|---|---|
| `maturityHours` | 72 | Пост участвует в сравнении и рейтингах, только если к наблюдению ему не меньше этого числа часов. Это редакционный порог, а не измеренный факт о Threads — требует утверждения владельцем. |
| `targetAgeHours`, `targetAgeToleranceHours` (6) | не задан | Дополнительно к `maturityHours`: только посты с возрастом наблюдения `target ± tolerance`. Для данных со снимками «на 24 ч / 7 дней». |
| `minSampleForComparison` | 3 | Минимум постов с известным значением в **каждом** окне для вывода об изменении. |
| `ranking.metric` | `views` | `views, likes, replies, reposts, shares, interactions, engagementRate`. |
| `ranking.statistic` | `median` | `median` или `mean` на пост. |
| `ranking.minPostsPerGroup` | 3 | Минимум постов с известным значением в группе. |
| `ranking.dimensions` | `['format','topic']` | Что ранжировать. |
| `ranking.allowedFormats`, `allowedTopics` | нет | Словарь. Метки вне словаря не ранжируются и попадают в `unrecognizedLabels`. |

Некорректный параметр заменяется значением по умолчанию, в отчёте появляется замечание `invalid_option` (статус `partial`).

## Выход (`ohv.analytics.report/1`)

```
schema, status, reasons[], observation, intake, periods{current,previous},
comparison, rankings, assumptions, interpretation
```

### `status`

| Значение | Когда |
|---|---|
| `ok` | Расчёт выполнен, ограничивающих замечаний нет. |
| `partial` | Расчёт выполнен, но есть замечания `severity: 'limiting'` (неполное покрытие, отклонённые посты, несравнимые окна, рейтинг не построен и т.п.). |
| `empty` | Вход корректен, но в текущем окне нет постов. |
| `invalid_input` | Вход не распознан; расчёта нет, в `reasons` ровно один код: `input_not_object`, `schema_mismatch`, `observed_at_invalid`, `scope_invalid`, `posts_not_array`, `too_many_posts`, `current_window_invalid`. |

`reasons[]` — `{ code, severity: 'info' | 'limiting', message, window? }`. Код стабилен, `message` — короткий русский текст для автора.

### Единицы и время

- Счётчики — целые числа, накопленные к `observedAt`.
- Доли (`engagementRate`, `aggregateRate`, `ratioToOverall`, `relative`) — **доля, не проценты** (0.11 = 11 %).
- Возраст — часы. Все моменты в отчёте — ISO 8601 UTC. В отчёте нет «времени генерации»: результат зависит только от входа.

### `intake` — покрытие входа

`received = accepted + Σ excluded`. `excluded` по причинам: `malformed_post, invalid_id, scope_mismatch, invalid_published_at, invalid_observed_at, published_after_observation, observed_before_published, observed_after_report, duplicate_identical, duplicate_superseded, conflicting_duplicate`. Дополнительно: `outsideWindows` (принятые посты вне обоих окон), `invalidMetricValues`, `postsWithoutMetricsObject`, `invalidLabels`, `excludedIdSample` (до 10 отсортированных id, без записей из чужого scope).

**Дубли** (по `id` в рамках `scope`): полностью одинаковые схлопываются; при одинаковой идентичности (`publishedAt`, `format`, `topic`) побеждает запись с более поздним наблюдением целиком (без слияния полей); если наблюдения одновременны, а значения различаются, или различается идентичность — исключаются **все** записи этого `id` (`conflicting_duplicate`).

### `periods.current|previous` — сводка окна

`window` (границы, длительность, `closedAtObservation`, `listingComplete`), `postCount`, `eligiblePostCount` / `ineligiblePostCount`, `metrics[name]`, `coverage[name]`, `engagement`, `observationAgeHours`.

`metrics` есть для `views, likes, replies, reposts, shares, interactions, engagementRate`; в каждом: `known, unknown, zero, total, mean, median, min, max`.

- Статистики считаются **только по известным значениям**; `unknown` в расчёт не входит и не равно нулю.
- `total` — сумма по известным постам, а не оценка по всем. `null` при отсутствии известных значений, при выходе за безопасный целый диапазон и всегда для `engagementRate` (доли не суммируются).
- `interactions = likes + replies + reposts + shares` (без `views`); `null`, если хотя бы одно слагаемое неизвестно. Это определение для утверждения владельцем.
- `engagementRate = interactions / views` на пост; `null`, если `interactions` неизвестны или `views` неизвестны/равны 0. `engagement.aggregateRate = Σ interactions / Σ views` по постам, где доля определена; `null` при нулевом или недоступном знаменателе. `postsWithZeroViews` показывает, сколько постов выпало из-за нулевого знаменателя.

Сводка окна включает **все** принятые посты окна «как есть на момент наблюдения». Сравнение и рейтинги используют только `eligible`-посты.

### `comparison` — правила сравнения

Статус `not_requested` | `comparable` | `not_comparable`. Сравнение выполняется, только если одновременно:

1. окна равной длины (`window_length_mismatch` иначе; календарные месяцы разной длины не сравниваются);
2. `previous.end ≤ current.start` (`windows_not_sequential`: пересечение или обратный порядок);
3. оба окна закончились к `observedAt` (`window_not_closed`);
4. полнота обоих списков подтверждена (`listingComplete: true`; иначе `listing_truncated` или `listing_completeness_unknown`);
5. в каждом окне не меньше `minSampleForComparison` постов, прошедших правила возраста (`insufficient_eligible_posts`).

Иначе `metrics = {}`, причины перечислены в `comparison.reasons`. Дополнительно: `previous_window_invalid`, `no_posts_in_current_window`.

При `comparable` для каждого показателя даются `currentKnown`, `previousKnown` и два `Change` (`median`, `mean`): `{ current, previous, absolute, relative, note }`.

- `note: 'insufficient_sample'` — в одном из окон известных значений меньше порога: `absolute` и `relative` равны `null`.
- `note: 'unavailable'` — значения нет в одном из окон.
- `note: 'relative_undefined_previous_zero'` — база сравнения не больше нуля: `absolute` дан, `relative = null`.

### `rankings` — ранжирование форматов и тем

Критерий всегда явно описан в `rankings.criterion` (показатель, статистика, порог, окно `current`, текст). Берутся посты текущего окна, прошедшие правила возраста. Группа ранжируется, если в ней не меньше `minPostsPerGroup` постов с известным значением; ранжирование строится при минимум двух таких группах (`insufficient_groups` иначе). Упорядочение — по убыванию статистики, равные значения делят место (1, 1, 3), порядок равных — по метке в порядке кодовых единиц. `ratioToOverall` = значение группы / та же статистика по всем подходящим постам; `null`, если она не больше нуля. Посты без метки считаются в `unlabeledPosts`, метки вне словаря — в `unrecognizedLabels`. Группы с малой выборкой перечислены в `unranked` с причиной.

### `assumptions` и `interpretation`

`assumptions` повторяет применённые пороги. `interpretation` содержит `causalClaims: false`, `forecastClaims: false` и правила прочтения; ChatGPT должен сохранять эти оговорки в ответе автору.

## Что отчёт гарантирует и чего не гарантирует

Гарантирует: детерминированность (одинаковый вход в любом порядке записей даёт побайтно одинаковый JSON); отсутствие мутации входа и общих ссылок с ним; независимость вызовов; отсутствие свободного текста постов в выходе; отсутствие `NaN`/`Infinity`; различение `null` и `0`.

Не гарантирует и не утверждает: причинно-следственные связи, прогноз просмотров, «вирусность», статистическую значимость различий между группами, полноту списка постов (если вызывающая сторона не подтвердила её через `listingComplete`), корректность самих значений провайдера.

## Известные ограничения

1. **Один срез метрик.** По одному снимку нельзя убрать эффект разного возраста постов: у предыдущего окна посты старше текущего как минимум на длину окна. Правило `maturityHours` лишь допускает, что показатели старше порога почти не растут; ядро не может это проверить. Корректное сравнение требует снимков на одинаковом возрасте (`targetAgeHours`), то есть данных `analytics.synced`/`analytics/delta` из OHV-002.
2. Рейтинги — наблюдения на малых выборках: время суток, длина, тема и сезонность не отделяются от формата.
3. При дубле побеждает запись с более поздним наблюдением целиком: если в ней `null`, а в старой было значение, значение пропадает.
4. Метки `format`/`topic` целиком на ответственности вызывающей стороны; ядро проверяет только вид строки.
5. Среднее — число с плавающей точкой; на одном движке JS результат детерминирован, но в JSON возможны длинные дроби.
