# OHV-MCP-006D — планировщик сбора исторических снимков

Код: `lib/analytics/collection-plan.ts`, типы `collection-plan-types.ts`. Тесты: `tests/analytics-collection-plan.test.cjs`.

Это **не** исполнитель расписания, cron, Redis-адаптер или сетевой клиент. Чистая функция `buildSnapshotCollectionPlan(input) → result`: без `Date.now`, таймеров, сети, записи и удаления; вход не изменяется; результат не делит с ним ссылки и не зависит от порядка записей. Результат — ограниченный **план одного прохода** потенциальных запросов, а не подтверждение их выполнения и не обещание получить метрики. Модуль не подключён к `index.ts`, MCP и маршрутам; 006A/006B не менялись и используются как есть.

## Вход `ohv.analytics.collection.plan.input/1`

Все параметры **явные**, значений по умолчанию политики нет. Любое отсутствующее или недопустимое значение — `invalid_input` с одним кодом.

| Поле | Правило | Код при ошибке |
|---|---|---|
| `reportAt` | Момент плана, ISO 8601 с поясом. Времени вызова модуль не читает. | `report_at_invalid` |
| `cutoffAt` | Граница удержания истории (как в 006B), `≤ reportAt`. | `cutoff_at_invalid` |
| `maxRecords` | Лимит записей истории (как в 006B), целое 1…10 000. | `max_records_invalid` |
| `targetAgeHours` | 24, 72 или 168. | `target_age_invalid` |
| `toleranceHours` | Число 0…12 (как в 006A), выражающееся целым числом миллисекунд. | `tolerance_invalid` |
| `maxPages` | Целое 0…10 — потолок числа заданий. | `max_pages_invalid` |
| `remainingRequests` | Целое ≥ 0 — **ориентир** оставшейся квоты, а не разрешение на запрос. | `remaining_requests_invalid` |
| `cooldownMinutes` | Целое 1…1440. | `cooldown_invalid` |
| `scope` | Один доверенный `{ workspaceId, platform:'threads', accountRef }`; id: `[A-Za-z0-9_\-:.]{1,128}`. | `scope_invalid` |
| `source` | Ровно `{ provider:'zernio', semantics:'zernio-threads/1' }`. | `source_unsupported` |
| `window` | `{ start, end, listingComplete, posts[] }`: независимый список публикаций, окно `[start, end)`. `listingComplete` **обязан быть явным** `true`/`false`/`null`; из истории не выводится. | `window_invalid` |
| `history` | Записи в формате `StoredHistoryRecord` (006B), не более 10 000. | `history_not_array`, `too_many_history` |
| `lastAttempts` | `{ publicationDate: 'YYYY-MM-DD' (UTC), attemptedAt }` этого scope, не более 10 000. Допустимы только эти два ключа. | `attempts_not_array`, `too_many_attempts` |

Публикаций в окне — не более 10 000 (`too_many_posts`).

### Список публикаций (`listing_invalid`, `invalid_input`)

Каждая запись `{ postId, publishedAt }`. Недопустимо и приводит к отказу всего плана (счётчики причин в `details`, идентификаторы не возвращаются): `malformed_listed_post`, `invalid_listed_post_id`, `invalid_listed_published_at`, `listed_post_in_future` (позже `reportAt`), `listed_post_outside_window`, `conflicting_listed_post` (один `postId` с разным `publishedAt`). Идентичные повторы схлопываются (`counts.listing.identicalDuplicatesCollapsed`).

### Журнал попыток (`attempts_invalid`, `invalid_input`)

Недопустимо: `malformed_attempt` (не объект или лишний ключ), `attempt_date_invalid` (не календарная дата `YYYY-MM-DD`), `attempted_at_invalid`, `attempt_date_in_future`, `attempted_at_in_future` (позже `reportAt`; равенство допустимо), `attempt_before_publication_date` (раньше 00:00 UTC даты), `conflicting_attempt` (две разные попытки на одну дату: «последняя» неоднозначна). Идентичные повторы схлопываются.

### История (`refused`)

История проверяется принятым модулем 006B (`buildHistoryStorageUpdate` с `incoming: []`), собственных правил проверки нет. Чужой scope/источник, повреждённая запись, непригодный статус, цепочка времени, больше двух вариантов на ключ, момент позже `reportAt` — `refused` / `history_invalid` со счётчиками причин 006B в `details`. Превышение `maxRecords` — `history_over_limit`. Просроченные по `cutoffAt` записи отсеиваются явно (`counts.history.expiredByCutoff`) и покрытием не считаются.

## Классификация публикаций

Для каждой перечисленной публикации (границы **включительны**, время UTC, расчёт в целых миллисекундах):

- начало допуска `lo = publishedAt + targetAgeHours − toleranceHours`;
- крайний момент `hi = publishedAt + targetAgeHours + toleranceHours`.

Порядок проверки:

1. **covered** — по `buildSnapshotSelection` (006A) есть допустимый выбранный снимок. Покрытие остаётся и после срока: новый запрос не тратится. Второго алгоритма выбора в модуле нет. Покрытый пост с неизвестными отдельными метриками остаётся покрытым, `null` не заменяется нулём: такие посты видны в `counts.posts.coveredWithUnknownMetrics` (неизвестны `views`, `likes`, `comments` или `shares` выбранного снимка; `0` — известное значение).
2. иначе `reportAt < lo` → **early**; `reportAt > hi` → **missed**; иначе → **due**.

Конфликт ближайшего момента (разные метрики или разный `publishedAt` при одном `snapshotAt`) **не считается покрытием** и дальним снимком не заменяется (006A). Такой пост классифицируется по времени как early/due/missed и учитывается в `counts.posts.withNearestConflict`; для due допускается новая попытка до края, но исправление конфликта **не гарантируется**. Историю нельзя запросить «на произвольный момент в прошлом», поэтому у missed заданий нет.

## Задания

Из due-публикаций формируется **не более одного задания на UTC-дату публикации**: `fromDate = toDate = publicationDate`. Группировка идёт по дате публикации (после приведения к UTC), а не по времени вызова. Порядок — earliest deadline first: `earliestDeadline` = наименьший крайний момент среди **due**-публикаций этой даты (покрытые и early/missed его не определяют), затем дата.

Так как окно допуска не длиннее 24 ч, за один проход due-публикации могут относиться не более чем к двум UTC-датам; `maxPages` до 10 — потолок, а не ожидаемое число заданий.

Порядок отбора: даты в порядке earliest deadline → **cooldown** → бюджет.

- **cooldown:** для даты с последней попыткой пропуск, если `reportAt < attemptedAt + cooldownMinutes`. На границе (`reportAt == attemptedAt + cooldownMinutes`) пауза закончилась. Cooldown действует на дату целиком и **не расходует бюджет**.
- **бюджет:** `maxJobs = min(maxPages, floor(remainingRequests / 2))`. Даты сверх `maxJobs` — `deferred_budget` (отсекаются самые поздние по дедлайну). Лимит не обходится пагинацией. `estimatedMaxRequests` каждого задания равно 2 (проверка аккаунта + запрос аналитики); сумма не превышает `remainingRequests`.

pending, неизвестный `snapshotAt`, конфликт и неполная страница **не вызывают автоповтор**: модуль не планирует повторов внутри прохода; при следующем вызове дата снова попадёт в план только если пост всё ещё due и пауза после записанной сервером попытки закончилась.

### Задание `jobs[]`

`order`, `publicationDate`, `fromDate`, `toDate`, `earliestDeadline`, `duePostCount`, `listedPostsOnDate`, `estimatedMaxRequests: 2`, `expectedPostIds` (до 25 собственных due-публикаций из проверенного списка, по крайнему моменту, затем по id) и `expectedPostIdsTruncated`.

`expectedPostIds` — **только диагностическая подсказка**: это не фильтр запроса, провайдер возвращает свою страницу, отсортированную у него, в которой могут быть и другие публикации даты, и не быть ожидаемых.

`partialOrCapacityRisk` и `riskFlags` (при риске первым идёт `partial_or_capacity_risk`, затем причины):

| Причина | Когда |
|---|---|
| `listing_incomplete` | `listingComplete = false`. |
| `listing_completeness_unknown` | `listingComplete = null`. |
| `window_does_not_cover_day` | Окно не покрывает весь UTC-день даты (`start > 00:00` или `end < 24:00`). |
| `day_not_closed` | День даты ещё не закончился к `reportAt`. |
| `known_posts_exceed_page` | В проверенном списке на эту дату более 25 публикаций (ёмкость первой страницы Zernio). |

Отсутствие флагов не обещает полного получения.

## Результат `ohv.analytics.collection.plan.result/1`

- `status`: `ok` (план построен, возможно пустой), `refused`, `invalid_input`. При не-`ok`: `jobs = []`, `skipped = []`, `counts = null`.
- `reasons[]`: `no_due_posts`, `budget_exhausted`, `jobs_deferred_budget`, `jobs_in_cooldown`, `partial_or_capacity_risk` (или код отказа).
- `skipped[]`: пропущенные даты с причиной `cooldown` или `deferred_budget`, `earliestDeadline`, `duePostCount`; для cooldown — `cooldownEndsAt` и `cooldownEndsBeforeDeadline` (если `false`, дата до конца допуска не освободится).
- `counts` и их **единицы**:
  - `counts.posts` — единицы: публикации проверенного списка. `listed = covered + early + missed + due`; `due = dueInJobs + dueInCooldown + dueInDeferredBudget`. Также `withNearestConflict`, `coveredWithUnknownMetrics`.
  - `counts.days` — единицы: UTC-даты публикации с due-постами. `dueDays = cooldown + deferred_budget + planned`.
  - `counts.maxJobs`, `counts.estimatedMaxRequests` (= `2 × planned`), `counts.history`, `counts.listing`, `counts.attempts`.
- `nextEligibleAt` / `nextEligibleBasis`: ближайшая **известная будущая** граница, после которой план может измениться по времени: `cooldown_end` (конец паузы, только если не позже дедлайна даты) или `early_window_start` (начало допуска early-публикации). Сброс квоты не предсказывается; бюджетные отсечения границ не дают. Это не обещание запуска.
- `listing`: `{ completenessProven: false, declaredComplete }` — наличие снимков полноту списка не доказывает, `declaredComplete` повторяет вход.
- `parameters`: применённые явные параметры (без подстановок).
- `interpretation`: `onePassPlanOnly: true`, `deliveryPromised: false`, `forecastsCoverage: false`, `predictsQuotaReset: false`, `autoRetry: false` и правила прочтения.

Невалидные и чужие идентификаторы нигде не возвращаются: в результате встречаются только `postId` проверенного собственного списка (`expectedPostIds`).

## Что план не делает

Не публикует, не прогнозирует охват, не выполняет запросы, не пишет и не удаляет данные, не проверяет реальную квоту и права: **квоту и отзыв доступа перед каждым внешним GET проверяет другой серверный модуль**. Фактический `snapshotAt` остаётся за источником, который может задерживать метрики; возврат ожидаемых постов не гарантируется.

## Ограничения

1. Допуск должен выражаться целым числом миллисекунд. Интеграционная версия согласует 006A, ядро и 006D по фактическому возрасту в миллисекундах. Границы и значения непосредственно за ними проверены для 24/72/168 ч и нескольких дробных допусков.
2. Сводка по неизвестным метрикам относится только к покрытым постам и к метрикам `zernio-threads/1`; отдельные `reposts` у источника не существуют.
3. Один проход: модуль не знает, что произошло после запроса. Результат попытки (получен/не получен/pending) обновляет серверная сторона через историю (006B) и журнал попыток.
4. Журнал попыток хранит одну запись на дату; многократные попытки за дату вызывающая сторона сворачивает до последней.
5. Список публикаций — единственный источник знания о том, какие посты существуют: посты, которых в нём нет, не планируются и не считаются потерянными.
