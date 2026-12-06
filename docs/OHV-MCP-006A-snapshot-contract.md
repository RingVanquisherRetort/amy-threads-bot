# OHV-MCP-006A — выбор исторических снимков на одинаковом возрасте

Код: `lib/analytics/history.ts` (+ типы `history-types.ts`). Тесты: `tests/analytics-history.test.cjs`.
Ядро 003A/004 не менялось: модуль готовит для него вход и параметры. Чистая функция `buildSnapshotSelection(input, options?)`: без I/O, времени, окружения и состояния, не изменяет вход, не бросает исключений, результат не зависит от порядка записей.

## Зачем

Один срез «сейчас» несравним по возрасту: старые посты накопили больше просмотров. Модуль берёт из истории **один реальный снимок на публикацию на целевом возрасте** (24, 72 или 168 ч), и только такие снимки попадают в сравнение.

## Вход `ohv.analytics.history.input/1`

| Поле | Правило |
|---|---|
| `reportAt` | Момент отчёта, ISO 8601 с поясом. Ничто не может быть позже него. |
| `scope` | `{ workspaceId, platform:'threads', accountRef }` — один server-verified scope; id: `[A-Za-z0-9_\-:.]{1,128}`. |
| `source` | `{ provider, semantics }`. `semantics`: `zernio-threads/1` или `canonical/1`. Один набор — одна семантика. |
| `windows.current` / `previous?` | `{ start, end, listingComplete, posts[] }`. Окно `[start, end)`. `listingComplete` **обязан быть явным** `true | false | null`; иначе вход отклоняется (`listing_complete_not_explicit`). Полнота не выводится из числа снимков. `posts[]` — `{ postId, publishedAt }`, список публикаций получен независимо от снимков. |
| `snapshots[]` | `{ scope, source?, postId, publishedAt, snapshotAt, retrievedAt, syncStatus, metrics }`. |

Снимок: `snapshotAt` — фактическое время обновления метрик (`null` = неизвестно); `retrievedAt` — когда прочитан; `syncStatus` — `synced | pending | unavailable`. Метрики: целое ≥ 0 — измерено (0 — настоящий ноль), `null`/отсутствие — неизвестно; прочее становится «неизвестно» (`intake.metricAdjustments.invalid_value`).

Метрики по семантике:

- `zernio-threads/1`: `views, likes, comments, shares`. `comments → replies`. `shares` — объединённые репосты и цитирования. Отдельный `reposts` всегда `null`; если источник всё же прислал `reposts` — он отбрасывается как пересекающийся (`overlapping_dropped`). Если рядом с `comments` пришёл расходящийся `replies` — `replies = null` (`alias_conflict`).
- `canonical/1`: `views, likes, replies, reposts, shares` как в 003A.

Лимиты: не более 10 000 снимков и 10 000 публикаций во всех окнах вместе (иначе `invalid_input`).

### Параметры

| Параметр | По умолчанию | Допустимо |
|---|---|---|
| `targetAgeHours` | 72 | 24, 72, 168 |
| `toleranceHours` | 6 | 0…12 |
| `minSampleForComparison` | 3 | целое 3…1000 (ниже 3 нельзя) |

Некорректные параметры — `invalid_input` (`options_invalid`), без тихой замены: целевой возраст меняет смысл анализа.

## Правила выбора снимка

Для каждой публикации из списка окна:

1. Запись отклоняется, если: чужой `scope` (workspace, платформа, аккаунт) или `source`; поста нет в списках; `syncStatus` не `synced` (pending/unavailable — никогда не нули); `snapshotAt` неизвестен или некорректен; нарушена цепочка **`publishedAt ≤ snapshotAt ≤ retrievedAt ≤ reportAt`**.
2. Остаются снимки с возрастом `snapshotAt − publishedAt` (время публикации из независимого списка) в пределах `target ± tolerance` (границы включаются). Возраст считается **только по `snapshotAt`**, `retrievedAt` его не подменяет.
3. Берётся ближайший к целевому возрасту; при равном расстоянии — **более раннее наблюдение**. Сравнение расстояний идёт в целых миллисекундах.
4. Без интерполяции и экстраполяции: нет снимка в допуске — публикация остаётся без измерения.
5. Дубли: записи одного поста с одним `snapshotAt`, одинаковым временем публикации и одинаковыми значениями схлопываются (остаётся раннее `retrievedAt`). Одиночный вариант с несовпадающим `publishedAt` отвергается. При нескольких валидных вариантах одного момента расхождение `publishedAt` либо метрик — **конфликт**, даже когда только один вариант совпадает со списком: если конфликтует ближайший момент, публикация остаётся без измерения (`conflicting_snapshot`), дальний снимок не подставляется; конфликт на менее подходящем моменте ближайшему не мешает. Различие `null` и `0` — это тоже различие значений.
6. Идентификаторы чужих и неизвестных записей в результат не попадают: в `posts[]` только публикации из переданных списков, прочее учитывается счётчиками.

## Результат `ohv.analytics.history.result/1`

| Поле | Содержание |
|---|---|
| `status` | `ok` (нет ограничивающих замечаний), `partial`, `empty` (в текущем окне нет публикаций), `invalid_input` (один код в `reasons`: `input_not_object, schema_mismatch, report_at_invalid, scope_invalid, source_invalid, source_semantics_unsupported, options_invalid, snapshots_not_array, too_many_snapshots, too_many_posts, current_window_invalid, listing_complete_not_explicit`). |
| `selectedAge` | Целевой возраст, допуск, `minAgeHours`, `maxAgeHours`, текст правила. |
| `intake` | `received = selectedRecords + Σ excluded`. Причины: `malformed_snapshot, scope_mismatch, source_mismatch, invalid_post_id, post_not_listed, published_at_invalid, published_at_mismatch, sync_status_invalid, sync_not_synced, snapshot_at_unknown, snapshot_at_invalid, retrieved_at_invalid, snapshot_before_published, snapshot_in_future, retrieved_before_snapshot, retrieved_after_report, outside_age_tolerance, duplicate_identical, conflicting_snapshot, not_selected_farther`. |
| `windows.*` | Покрытие окна: `listedPosts`, `withMeasurement`, `withoutMeasurement`, `measuredShare`, `listingComplete` (как передан) и `effectiveListingComplete` (что уходит ядру), `closedAtReport`, `listingIssues`, возраст выбранных снимков, по каждой метрике `known / unknown / zero`. |
| `posts[]` | По публикации: `selected` (`snapshotAt`, `retrievedAt`, `ageHours`, `distanceHours`) или `no_measurement` с причиной `no_snapshot`, `no_valid_snapshot`, `no_snapshot_at_target_age`, `conflicting_snapshot`; `rejected` — счётчики отклонённых записей поста. |
| `comparison` | `not_requested` / `ready` / `blocked` + `reasons` и готовность по метрикам. |
| `analytics` | `{ input, options }` для `buildAnalyticsReport` (null при `invalid_input`). |

### Когда сравнение запрещено (`comparison.status = 'blocked'`)

`listing_truncated` (`false`), `listing_completeness_unknown` (`null`), `window_length_mismatch`, `windows_not_sequential`, `window_not_closed` (окно не закончилось к `reportAt`), `listing_integrity_issue` (ошибки в списке публикаций), `posts_without_measurement` (**хотя бы у одной** публикации обоих окон нет подходящего снимка), `insufficient_measured_posts` (меньше порога измеренных постов в любом окне), `insufficient_known_values` (ни один показатель не набирает порог известных значений в обоих окнах), `previous_window_invalid`. При `ready` отдельные показатели без достаточной выборки помечены `comparable: false`.

## Что передаётся ядру

- `observedAt` отчёта = `reportAt`; у каждой выбранной публикации `observedAt = snapshotAt` (не `reportAt` и не `retrievedAt`).
- `targetAgeHours`, `targetAgeToleranceHours` явные; `maturityHours = max(0, target − tolerance)` — нижняя граница выбранного возраста, чтобы ядро не отсеяло допустимые снимки (в частности 24 ч → 18). Тот же предикат возраста, что у ядра, применён при выборе.
- Во вход попадают только публикации с выбранным снимком. Если сравнение не `ready`, **`windows.previous` во вход не включается** — ядро не может выдать сравнение. Публикации без измерения видны в `windows` и `posts` этого модуля, но не в ядре.
- `listingComplete` для ядра: `true` только если подтверждён вызывающим, все публикации окна измерены и список без ошибок; `false`, если не подтверждён как полный или есть публикации без измерения; иначе `null`.
- `ranking.dimensions = []`: формат и тема не передаются и не придумываются, рейтинги не запрашиваются.
- `interactions` и `engagementRate` ядро не считает, пока `reposts = null` (Zernio) или метрики неполны.

## Обязанности адаптера

1. Передавать `snapshotAt` только из реального поля источника (Zernio `analytics.lastUpdated`). Если его нет — `null`; **подставлять `retrievedAt` нельзя**.
2. Для `pending`/`unavailable` передавать статус как есть; метрики не заменять нулями.
3. Список публикаций окна получать независимо от снимков и передавать явную полноту (`hasMore: true` → `false`; `hasMore: false` само по себе полноту не доказывает → `null`, пока не подтверждено иначе).
4. Не смешивать наборы разных аккаунтов/workspace/источников в одном вызове.

## Гарантии и ограничения

Гарантируется: детерминированность (перестановка входа даёт побайтно тот же результат), отсутствие мутации и общих ссылок, различие `0` и `null`, отсутствие свободного текста и чужих идентификаторов в выходе, описательный характер (`causalClaims:false`, `forecastClaims:false`, `interpolation:false`).

Ограничения:
1. Это выбор из уже существующей истории; хранилище снимков (workspace/account/post/time) и их сбор — отдельные задачи (004 §5). Без снимков на нужном возрасте сравнение недель остаётся заблокированным.
2. Допустимые возрасты — только 24/72/168 ч, допуск ≤ 12 ч; другие значения требуют изменения контракта.
3. Выбирается ближайший снимок, даже если все его метрики `null`: он остаётся измерением «неизвестно», а не пропуском.
4. Различия медиан и средних по малым выборкам — наблюдения; значимость не проверяется, причины не объясняются.
5. Окна принимаются с любым смещением в ISO 8601, в результате все моменты в UTC.

## Техническая приёмка и границы интеграции

Интеграционный модуль экспортируется из `lib/analytics/index.ts`. Дополнительно
`mapZernioHistoryPage(scope, page, retrievedAt)` — чистый адаптер проверенной,
квотированной страницы Zernio в список публикаций и снимки будущего хранилища.
Он вызывается только доверенным серверным кодом, не MCP-клиентом; scope должен
быть подтверждён OAuth и проверенной привязкой. Адаптер не выполняет запросы,
не сохраняет историю, не доказывает полноту и не включён в живой MCP-маршрут.
`snapshotAt = lastUpdated ?? null`, `retrievedAt` отдельно.
Для несинхронизированных записей все метрики неизвестны. Входные даты страницы
интерпретируются как UTC, включительная конечная дата преобразуется в правую
исключительную границу.

В технической приёмке усилена изоляция результатов (включая отсутствие previous),
отбрасываются публикации с `publishedAt > reportAt` с причиной
`listed_post_after_report`, время извлечения источника входа ядра учитывает
только переданные ядру публикации (не исключённое предыдущее окно).
Группировка повторов не копирует массив на каждом добавлении.
Пилотные параметры: 72 ± 6 ч, минимум 3 поста; доступны только 24/72/168 ч,
допуск ≤ 12 ч. Это описательное сравнение, не утверждение статистической
значимости или окончательные коммерческие параметры.

Хранилище истории, проверенная полнота списков двух окон и контролируемый
сбор снимков — отдельные задачи. Текущий отчёт live не меняется.
