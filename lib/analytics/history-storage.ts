// OHV-MCP-006B — нормализация, объединение и ограничение объёма исторических снимков перед серверным хранением.
// Чистая функция: без Redis, сети, времени и состояния; вход не изменяется; результат не зависит от порядка записей.
// Модуль ничего не удаляет и не записывает: он возвращает новое состояние набора, а вызывающий сервер решает, как его сохранить.
import { isPlainRecord, own } from './normalize';
import { compareText } from './stats';
import { formatInstant, parseInstant } from './time';
import {
  HISTORY_STORAGE_INPUT_SCHEMA,
  HISTORY_STORAGE_RESULT_SCHEMA,
  INCOMING_REJECTION_REASONS,
  MAX_INCOMING_PAGE,
  MAX_STORED_RECORDS,
  MAX_VARIANTS_PER_KEY,
  STORAGE_SOURCE,
  UNUSABLE_REASONS,
  type ExistingInvalidReason,
  type HistoryStorageCounts,
  type HistoryStorageResult,
  type IncomingRejectionReason,
  type StoredHistoryRecord,
  type UnusableReason,
} from './history-storage-types';

const ID_PATTERN = /^[A-Za-z0-9_\-:.]{1,128}$/;
const METRIC_KEYS = ['views', 'likes', 'comments', 'shares'] as const;
type MetricKey = (typeof METRIC_KEYS)[number];
type MetricVector = [number | null, number | null, number | null, number | null];

interface Rec {
  postId: string;
  publishedMs: number;
  snapshotMs: number;
  retrievedMs: number;
  m: MetricVector;
}

type Validation =
  | { kind: 'ok'; rec: Rec }
  | { kind: 'unusable'; reason: UnusableReason }
  | { kind: 'reject'; reason: IncomingRejectionReason };

interface Scope {
  workspaceId: string;
  platform: 'threads';
  accountRef: string;
}

// ───────────── Ключ ─────────────

/**
 * Составной ключ записи: (workspace, платформа, нативный аккаунт Threads, provider, semantics, postId, snapshotAt).
 * Части имеют длинный префикс, поэтому ключ однозначен (разбить иначе нельзя). Для непроверенного ввода возвращает null:
 * ключ строится только из полей, прошедших те же проверки, что и при сохранении.
 */
export function historyRecordKey(record: unknown): string | null {
  try {
    const scope = own(record, 'scope');
    const source = own(record, 'source');
    const workspaceId = own(scope, 'workspaceId');
    const platform = own(scope, 'platform');
    const accountRef = own(scope, 'accountRef');
    const provider = own(source, 'provider');
    const semantics = own(source, 'semantics');
    const postId = own(record, 'postId');
    const snapshotMs = parseInstant(own(record, 'snapshotAt'));
    if (typeof workspaceId !== 'string' || !ID_PATTERN.test(workspaceId)) return null;
    if (platform !== 'threads') return null;
    if (typeof accountRef !== 'string' || !ID_PATTERN.test(accountRef)) return null;
    if (provider !== STORAGE_SOURCE.provider || semantics !== STORAGE_SOURCE.semantics) return null;
    if (typeof postId !== 'string' || !ID_PATTERN.test(postId) || snapshotMs === null) return null;
    const parts = ['ohv-hist/1', workspaceId, platform, accountRef, provider, semantics, postId, String(snapshotMs)];
    return parts.map((p) => `${p.length}:${p}`).join('|');
  } catch {
    return null;
  }
}

// ───────────── Проверка записи ─────────────

function parseScope(raw: unknown): Scope | null {
  const workspaceId = own(raw, 'workspaceId');
  const platform = own(raw, 'platform');
  const accountRef = own(raw, 'accountRef');
  if (typeof workspaceId !== 'string' || !ID_PATTERN.test(workspaceId)) return null;
  if (platform !== 'threads') return null;
  if (typeof accountRef !== 'string' || !ID_PATTERN.test(accountRef)) return null;
  return { workspaceId, platform: 'threads', accountRef };
}

function parseMetrics(raw: unknown): MetricVector | null {
  if (!isPlainRecord(raw)) return null;
  const allowed = new Set<string>(METRIC_KEYS);
  if (Object.keys(raw).some((k) => !allowed.has(k))) return null; // replies/reposts и прочее — не семантика zernio-threads/1
  const out: (number | null)[] = [];
  for (const key of METRIC_KEYS as readonly MetricKey[]) {
    const v = own(raw, key);
    if (v === undefined || v === null) out.push(null); // отсутствие поля = неизвестно
    else if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) out.push(v === 0 ? 0 : v); // известный ноль сохраняется
    else return null; // некорректное значение не превращается молча в null
  }
  return out as MetricVector;
}

function validate(raw: unknown, scope: Scope, reportMs: number): Validation {
  try {
    if (!isPlainRecord(raw)) return { kind: 'reject', reason: 'malformed_record' };
    const sc = parseScope(own(raw, 'scope'));
    if (!sc || sc.workspaceId !== scope.workspaceId || sc.platform !== scope.platform || sc.accountRef !== scope.accountRef) return { kind: 'reject', reason: 'scope_mismatch' };
    const src = own(raw, 'source');
    if (own(src, 'provider') !== STORAGE_SOURCE.provider || own(src, 'semantics') !== STORAGE_SOURCE.semantics) return { kind: 'reject', reason: 'source_mismatch' };
    const postId = own(raw, 'postId');
    if (typeof postId !== 'string' || !ID_PATTERN.test(postId)) return { kind: 'reject', reason: 'invalid_post_id' };
    const publishedMs = parseInstant(own(raw, 'publishedAt'));
    if (publishedMs === null) return { kind: 'reject', reason: 'published_at_invalid' };
    const status = own(raw, 'syncStatus');
    if (status !== 'synced' && status !== 'pending' && status !== 'unavailable') return { kind: 'reject', reason: 'sync_status_invalid' };
    if (status !== 'synced') return { kind: 'unusable', reason: 'sync_not_synced' };
    const rawSnap = own(raw, 'snapshotAt');
    if (rawSnap === null || rawSnap === undefined) return { kind: 'unusable', reason: 'snapshot_at_unknown' }; // retrievedAt его не заменяет
    const snapshotMs = parseInstant(rawSnap);
    if (snapshotMs === null) return { kind: 'reject', reason: 'snapshot_at_invalid' };
    const retrievedMs = parseInstant(own(raw, 'retrievedAt'));
    if (retrievedMs === null) return { kind: 'reject', reason: 'retrieved_at_invalid' };
    if (snapshotMs < publishedMs) return { kind: 'reject', reason: 'snapshot_before_published' };
    if (snapshotMs > reportMs) return { kind: 'reject', reason: 'snapshot_in_future' };
    if (retrievedMs < snapshotMs) return { kind: 'reject', reason: 'retrieved_before_snapshot' };
    if (retrievedMs > reportMs) return { kind: 'reject', reason: 'retrieved_after_report' };
    const m = parseMetrics(own(raw, 'metrics'));
    if (!m) return { kind: 'reject', reason: 'metrics_invalid' };
    return { kind: 'ok', rec: { postId, publishedMs, snapshotMs, retrievedMs, m } };
  } catch {
    return { kind: 'reject', reason: 'malformed_record' }; // в том числе геттеры, бросающие исключение
  }
}

// ───────────── Варианты ─────────────

/** Вариант = время публикации + метрики. null и 0 различаются. */
const fingerprint = (r: Rec): string => `${r.publishedMs}|${r.m.map((v) => (v === null ? 'n' : String(v))).join(',')}`;
const groupKey = (r: Rec): string => `${r.postId}\u0000${r.snapshotMs}`;

interface Group {
  existing: Map<string, Rec>;
  incoming: Map<string, { rec: Rec; copies: number }>;
}

function toStored(r: Rec, scope: Scope): StoredHistoryRecord {
  return {
    scope: { workspaceId: scope.workspaceId, platform: 'threads', accountRef: scope.accountRef },
    source: { provider: 'zernio', semantics: 'zernio-threads/1' },
    postId: r.postId,
    publishedAt: formatInstant(r.publishedMs),
    snapshotAt: formatInstant(r.snapshotMs),
    retrievedAt: formatInstant(r.retrievedMs),
    syncStatus: 'synced',
    metrics: { views: r.m[0], likes: r.m[1], comments: r.m[2], shares: r.m[3] },
  };
}

function ordered<T extends string>(codes: readonly T[], map: Map<T, number>): Partial<Record<T, number>> {
  const out: Partial<Record<T, number>> = {};
  for (const c of codes) { const n = map.get(c); if (n) out[c] = n; }
  return out;
}

function fail(status: 'refused' | 'invalid_input', code: string, message: string, extra: Partial<HistoryStorageResult> = {}): HistoryStorageResult {
  return {
    schema: HISTORY_STORAGE_RESULT_SCHEMA, status, reasons: [{ code, message }], changed: false, records: null,
    counts: null, limits: null, retention: null, existingInvalid: null, listing: { completenessProven: false }, ...extra,
  };
}

/**
 * Единственная точка входа. Не бросает исключений. При status ≠ 'ok' records = null: состояние хранилища менять нельзя.
 */
export function buildHistoryStorageUpdate(input: unknown): HistoryStorageResult {
  try {
    return build(input);
  } catch {
    return fail('invalid_input', 'internal_error', 'Не удалось разобрать входные данные.');
  }
}

function build(input: unknown): HistoryStorageResult {
  if (!isPlainRecord(input)) return fail('invalid_input', 'input_not_object', 'Вход должен быть объектом.');
  if (own(input, 'schema') !== HISTORY_STORAGE_INPUT_SCHEMA) return fail('invalid_input', 'schema_mismatch', `Ожидается schema ${HISTORY_STORAGE_INPUT_SCHEMA}.`);
  const reportMs = parseInstant(own(input, 'reportAt'));
  if (reportMs === null) return fail('invalid_input', 'report_at_invalid', 'reportAt должен быть моментом ISO 8601 с часовым поясом.');
  const cutoffMs = parseInstant(own(input, 'cutoffAt'));
  if (cutoffMs === null || cutoffMs > reportMs) return fail('invalid_input', 'cutoff_at_invalid', 'cutoffAt обязателен: момент ISO 8601 с поясом, не позже reportAt.');
  const maxRecords = own(input, 'maxRecords');
  if (typeof maxRecords !== 'number' || !Number.isInteger(maxRecords) || maxRecords < 1 || maxRecords > MAX_STORED_RECORDS) {
    return fail('invalid_input', 'max_records_invalid', `maxRecords обязателен: целое 1…${MAX_STORED_RECORDS}.`);
  }
  const scope = parseScope(own(input, 'scope'));
  if (!scope) return fail('invalid_input', 'scope_invalid', 'scope: workspaceId, platform "threads" и accountRef обязательны.');
  const src = own(input, 'source');
  if (own(src, 'provider') !== STORAGE_SOURCE.provider || own(src, 'semantics') !== STORAGE_SOURCE.semantics) {
    return fail('invalid_input', 'source_unsupported', 'Поддерживается только источник zernio / zernio-threads/1.');
  }
  const existingRaw = own(input, 'existing');
  const incomingRaw = own(input, 'incoming');
  if (!Array.isArray(existingRaw)) return fail('invalid_input', 'existing_not_array', 'existing должен быть массивом.');
  if (!Array.isArray(incomingRaw)) return fail('invalid_input', 'incoming_not_array', 'incoming должен быть массивом.');
  if (existingRaw.length > MAX_STORED_RECORDS) return fail('invalid_input', 'too_many_existing', `Не более ${MAX_STORED_RECORDS} имеющихся записей.`);
  if (incomingRaw.length > MAX_INCOMING_PAGE) return fail('invalid_input', 'too_many_incoming', `Не более ${MAX_INCOMING_PAGE} новых снимков.`);

  const groups = new Map<string, Group>();
  const group = (key: string): Group => {
    let g = groups.get(key);
    if (!g) { g = { existing: new Map(), incoming: new Map() }; groups.set(key, g); }
    return g;
  };

  // ── Имеющиеся записи: повреждение — отказ всей операции, не молчаливая потеря ──
  const existingInvalid = new Map<ExistingInvalidReason, number>();
  const bumpInvalid = (r: ExistingInvalidReason) => existingInvalid.set(r, (existingInvalid.get(r) ?? 0) + 1);
  const expiredVariants = new Map<string, Set<string>>();
  let existingExpired = 0;
  let identicalCollapsed = 0;
  for (const raw of existingRaw) {
    const v = validate(raw, scope, reportMs);
    if (v.kind !== 'ok') { bumpInvalid(v.reason); continue; }
    if (v.rec.snapshotMs < cutoffMs) {
      existingExpired++;
      // Validate the persisted invariant before retention. Corruption must
      // not be silently erased just because this key is now expired.
      const key = groupKey(v.rec);
      const variants = expiredVariants.get(key) ?? new Set<string>();
      variants.add(fingerprint(v.rec));
      expiredVariants.set(key, variants);
      continue;
    }
    const g = group(groupKey(v.rec));
    const fp = fingerprint(v.rec);
    const have = g.existing.get(fp);
    if (!have) g.existing.set(fp, v.rec);
    else { identicalCollapsed++; if (v.rec.retrievedMs < have.retrievedMs) g.existing.set(fp, v.rec); }
  }
  for (const g of groups.values()) if (g.existing.size > MAX_VARIANTS_PER_KEY) bumpInvalid('variant_limit_exceeded');
  for (const variants of expiredVariants.values()) if (variants.size > MAX_VARIANTS_PER_KEY) bumpInvalid('variant_limit_exceeded');
  if (existingInvalid.size > 0) {
    const codes: readonly ExistingInvalidReason[] = [...INCOMING_REJECTION_REASONS, ...UNUSABLE_REASONS, 'variant_limit_exceeded'];
    return fail('refused', 'existing_records_invalid', 'Среди имеющихся записей есть недопустимые: операция отклонена целиком.', {
      existingInvalid: ordered(codes, existingInvalid),
    });
  }

  // ── Новая страница ──
  const rejected = new Map<IncomingRejectionReason, number>();
  const unusable = new Map<UnusableReason, number>();
  let expired = 0;
  for (const raw of incomingRaw) {
    const v = validate(raw, scope, reportMs);
    if (v.kind === 'reject') { rejected.set(v.reason, (rejected.get(v.reason) ?? 0) + 1); continue; }
    if (v.kind === 'unusable') { unusable.set(v.reason, (unusable.get(v.reason) ?? 0) + 1); continue; }
    if (v.rec.snapshotMs < cutoffMs) { expired++; continue; }
    const g = group(groupKey(v.rec));
    const fp = fingerprint(v.rec);
    const have = g.incoming.get(fp);
    if (!have) g.incoming.set(fp, { rec: v.rec, copies: 1 });
    else { have.copies++; if (v.rec.retrievedMs < have.rec.retrievedMs) have.rec = v.rec; }
  }

  // ── Объединение по ключам; итог не зависит от порядка входа ──
  let accepted = 0, duplicate = 0, conflicting = 0, lowered = 0, notStored = 0, newlyConflicted = 0;
  const resultRecs: Rec[] = [];
  for (const g of groups.values()) {
    const kept = new Map(g.existing);
    const fresh: { fp: string; rec: Rec; copies: number }[] = [];
    for (const [fp, inc] of g.incoming) {
      const old = g.existing.get(fp);
      if (old) {
        duplicate += inc.copies;
        if (inc.rec.retrievedMs < old.retrievedMs) { kept.set(fp, inc.rec); lowered++; } // чтение только раньше, никогда не позже
      } else fresh.push({ fp, rec: inc.rec, copies: inc.copies });
    }
    fresh.sort((a, b) => compareText(a.fp, b.fp));
    const variants = g.existing.size + fresh.length;
    for (const f of fresh) {
      if (variants === 1) accepted++; else conflicting++;
      duplicate += f.copies - 1;
    }
    const slots = Math.max(0, MAX_VARIANTS_PER_KEY - g.existing.size);
    fresh.slice(0, slots).forEach((f) => kept.set(f.fp, f.rec));
    notStored += Math.max(0, fresh.length - slots);
    if (variants >= 2 && g.existing.size < 2) newlyConflicted++;
    resultRecs.push(...kept.values());
  }

  const recordsAfterExpiry = existingRaw.length - existingExpired - identicalCollapsed;
  const counts: HistoryStorageCounts = {
    incoming: {
      received: incomingRaw.length, accepted, duplicate, conflicting,
      unusable: [...unusable.values()].reduce((a, b) => a + b, 0),
      expired,
      rejected: [...rejected.values()].reduce((a, b) => a + b, 0),
      unusableReasons: ordered(UNUSABLE_REASONS, unusable),
      rejectedReasons: ordered(INCOMING_REJECTION_REASONS, rejected),
    },
    existing: { received: existingRaw.length, retained: recordsAfterExpiry, expired: existingExpired, identicalCollapsed },
    conflicts: { keysConflicted: 0, keysNewlyConflicted: newlyConflicted, variantsNotStored: notStored },
    retrievedAtLowered: lowered,
  };
  const limits = { maxRecords, recordsAfterExpiry, recordsWouldBe: resultRecs.length };
  const retention = { reportAt: formatInstant(reportMs), cutoffAt: formatInstant(cutoffMs) };

  // ── Лимит: отказ целиком, без частичного изменения и без молчаливых потерь ──
  if (resultRecs.length > maxRecords) {
    return fail('refused', 'record_limit_exceeded', `Результат содержал бы ${resultRecs.length} записей при лимите ${maxRecords}: операция отклонена целиком.`, { counts, limits, retention });
  }

  resultRecs.sort((a, b) => compareText(a.postId, b.postId) || a.snapshotMs - b.snapshotMs || compareText(fingerprint(a), fingerprint(b)));
  const perKey = new Map<string, number>();
  for (const r of resultRecs) perKey.set(groupKey(r), (perKey.get(groupKey(r)) ?? 0) + 1);
  counts.conflicts.keysConflicted = [...perKey.values()].filter((n) => n >= 2).length;
  const added = resultRecs.length - recordsAfterExpiry; // новые сохранённые варианты
  const changed = added > 0 || lowered > 0 || existingExpired > 0 || identicalCollapsed > 0;
  const reasons: { code: string; message: string }[] = [];
  if (counts.conflicts.keysConflicted > 0) reasons.push({ code: 'conflicts_present', message: 'В наборе есть конфликтные снимки: измерением они не станут, пока источник не подтвердит одно значение под новым snapshotAt.' });
  return {
    schema: HISTORY_STORAGE_RESULT_SCHEMA, status: 'ok', reasons, changed,
    records: resultRecs.map((r) => toStored(r, scope)),
    counts, limits, retention, existingInvalid: null, listing: { completenessProven: false },
  };
}
