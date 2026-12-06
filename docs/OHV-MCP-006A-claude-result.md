# CLAUDE-RESULT — OHV-MCP-006A: снимки одинакового возраста

База: feat/ohvatych-mcp-integration @ cbbcaa10 (по `BASE-MANIFEST.json`). Только новые файлы; существующие не менялись (SHA-256 всех 13 файлов манифеста сверены: отличий 0). GitHub, сеть и пакеты не использовались.

## Файлы
- `lib/analytics/history.ts` — `buildSnapshotSelection(input, options?)`: выбор снимков, покрытие, готовность сравнения, подготовка `AnalyticsInput` и параметров ядра.
- `lib/analytics/history-types.ts` — типы и константы контракта.
- `tests/analytics-history.test.cjs` — 28 тестов (самотранспиляция через `typescript`, свой каталог `.test-build/analytics-history`, подхватывается `tests/*.test.cjs`).
- `docs/OHV-MCP-006A-snapshot-contract.md` — контракт.
- `OHV-MCP-006A.patch` — unified diff.

## Проверки (фактически)
Среда: Node v22, tsc 6.0.3, без `node_modules` и сети.
- `node --test tests/analytics-history.test.cjs` → 28/28.
- Вместе с принятым `tests/analytics.test.cjs` (как параллельный `node --test tests/*.test.cjs`) → 63/63.
- Строгий typecheck (`--strict --noUnusedLocals --noUnusedParameters`, ES2022/bundler) и вариант `module node16 --strict` из `npm test` на новых файлах → без ошибок.
- Проверка тестов на поломку: 11 намеренных дефектов (tie-break, граница допуска, `retrievedAt > reportAt`, произвольный выбор при конфликте, pending/unavailable, чужой аккаунт, maturity, подмножество как «полный список», пересекающийся reposts, малая выборка, `observedAt = reportAt`) — каждый ловится.
- Модуль прогнан вместе с ядром: подготовленный вход принят `buildAnalyticsReport` для 24/72/168 ч без отсева постов, у выбранных `observedAt = snapshotAt`.
- **Не запускалось:** `npm ci`, полный `npm test` (включая MCP), `npm run typecheck` по проекту, `lint`, `build`, Node 20 и TypeScript 5.x из CI. Просьба прогнать CI.

## Ключевые решения
- Ядро не менялось. Если сравнение не `ready`, `windows.previous` во вход ядра не передаётся: сравнение невозможно даже при достаточной выборке. Публикации без снимков остаются в покрытии модуля, но не в ядре.
- Zernio: `comments→replies`, `shares` — объединённые репосты и цитирования, `reposts` всегда `null` ⇒ `interactions`/ER ядро не считает.
- `maturityHours = target − tolerance` (24 ч → 18), тот же предикат возраста, что у ядра.
- Рейтинги не запрашиваются, формат и тема не передаются.
- Продуктовые значения (72 ± 6, минимум 3, допуск ≤ 12 ч, только 24/72/168) — пилотные, ждут утверждения Ивана.

## Предложения для интеграции (не выполнялись)
1. `lib/analytics/index.ts`: `export { buildSnapshotSelection } from './history'; export * from './history-types';` (коллизий имён с `types.ts` нет).
2. Адаптер Zernio→снимок: `snapshotAt` только из `analytics.lastUpdated`, иначе `null`; `retrievedAt` — отдельно, подставлять его нельзя. Полнота списка: `hasMore:true → false`, иначе `null`.
3. Хранилище снимков по `(workspace, account, post, snapshotAt)` — без него сравнение недель остаётся заблокированным (004 §5).

## Ограничения
См. раздел «Гарантии и ограничения» контракта. Главное: модуль выбирает из уже имеющейся истории, сам снимки не собирает; различия — описательные наблюдения без значимости и причин.
