// OHV-MCP-006B — контракт подготовки записей истории к серверному хранению.
// Только типы и константы. Модуль ничего не пишет и не читает: он возвращает новое состояние набора записей.
import type { HistoryScope } from './history-types';

export const HISTORY_STORAGE_INPUT_SCHEMA = 'ohv.analytics.history.storage.input/1' as const;
export const HISTORY_STORAGE_RESULT_SCHEMA = 'ohv.analytics.history.storage.result/1' as const;

/** Максимум уже имеющихся записей на вход и максимально допустимый maxRecords (совпадает с лимитом выбора 006A). */
export const MAX_STORED_RECORDS = 10_000;
/** Максимум снимков в одной новой странице провайдера. */
export const MAX_INCOMING_PAGE = 25;
/** Различающихся вариантов на один ключ (пост, snapshotAt). Два достаточно: ядро 006A видит конфликт при ≥ 2. */
export const MAX_VARIANTS_PER_KEY = 2;

export const STORAGE_SOURCE = Object.freeze({ provider: 'zernio', semantics: 'zernio-threads/1' } as const);
export type StorageSource = { provider: 'zernio'; semantics: 'zernio-threads/1' };

/** Метрики источника zernio-threads/1: целое ≥ 0 или null. Отдельных replies/reposts нет. */
export interface StoredMetrics {
  views: number | null;
  likes: number | null;
  comments: number | null;
  /** Объединённые репосты и цитирования Zernio. */
  shares: number | null;
}

/**
 * Запись истории. Совместима с HistorySnapshotInput из 006A: её можно передавать
 * в buildSnapshotSelection без преобразования. Все моменты — ISO 8601 UTC.
 */
export interface StoredHistoryRecord {
  scope: HistoryScope;
  source: StorageSource;
  postId: string;
  publishedAt: string;
  /** Реальное время обновления метрик у источника. Никогда не подменяется retrievedAt. */
  snapshotAt: string;
  /** Самое раннее чтение этого значения. Повторное чтение его не «освежает». */
  retrievedAt: string;
  syncStatus: 'synced';
  metrics: StoredMetrics;
}

export interface HistoryStorageInput {
  schema: typeof HISTORY_STORAGE_INPUT_SCHEMA;
  /** Момент операции. Ничто не может быть позже него. */
  reportAt: string;
  /** Явная граница удержания: снимки с snapshotAt РАНЬШЕ cutoffAt просрочены. snapshotAt == cutoffAt сохраняется. cutoffAt ≤ reportAt. */
  cutoffAt: string;
  /** Явный лимит записей результата: целое 1…10 000. Значения по умолчанию нет. */
  maxRecords: number;
  scope: HistoryScope;
  source: StorageSource;
  /** Уже сохранённые записи этого scope и источника (не более 10 000). */
  existing: StoredHistoryRecord[];
  /** Новая проверенная страница провайдера (не более 25 снимков), например из mapZernioHistoryPage. */
  incoming: unknown[];
}

export const INCOMING_REJECTION_REASONS = [
  'malformed_record',
  'scope_mismatch',
  'source_mismatch',
  'invalid_post_id',
  'published_at_invalid',
  'sync_status_invalid',
  'snapshot_at_invalid',
  'retrieved_at_invalid',
  'snapshot_before_published',
  'snapshot_in_future',
  'retrieved_before_snapshot',
  'retrieved_after_report',
  'metrics_invalid',
] as const;
export type IncomingRejectionReason = (typeof INCOMING_REJECTION_REASONS)[number];

export const UNUSABLE_REASONS = ['sync_not_synced', 'snapshot_at_unknown'] as const;
export type UnusableReason = (typeof UNUSABLE_REASONS)[number];

/** Причины, по которым ранее сохранённая запись считается повреждённой (приводит к отказу всей операции). */
export type ExistingInvalidReason = IncomingRejectionReason | UnusableReason | 'variant_limit_exceeded';

export type HistoryStorageStatus = 'ok' | 'refused' | 'invalid_input';

export interface HistoryStorageCounts {
  incoming: {
    received: number;
    /** Новый ключ с единственным вариантом. */
    accepted: number;
    /** Идентичный повтор (в том числе уже сохранённого или другой копии на этой странице). */
    duplicate: number;
    /** Новый вариант для ключа, где значения различаются (конфликт). Считается по одному на вариант. */
    conflicting: number;
    /** pending / unavailable / неизвестный snapshotAt: измерением быть не может, не хранится. */
    unusable: number;
    /** snapshotAt раньше cutoffAt. */
    expired: number;
    /** Недопустимые или чужие записи. Идентификаторы не раскрываются. */
    rejected: number;
    unusableReasons: Partial<Record<UnusableReason, number>>;
    rejectedReasons: Partial<Record<IncomingRejectionReason, number>>;
  };
  existing: {
    received: number;
    /** Сколько осталось после отсева просроченных и схлопывания идентичных. */
    retained: number;
    expired: number;
    identicalCollapsed: number;
  };
  conflicts: {
    /** Ключей в результате, где сохранено ≥ 2 различающихся варианта. */
    keysConflicted: number;
    /** Ключей, ставших конфликтными в этой операции. */
    keysNewlyConflicted: number;
    /** Различающихся вариантов сверх двух, не сохранённых (конфликт при этом остаётся видимым). */
    variantsNotStored: number;
  };
  /** Идентичные записи с более ранним retrievedAt, снизившие сохранённое чтение. */
  retrievedAtLowered: number;
}

export interface HistoryStorageResult {
  schema: typeof HISTORY_STORAGE_RESULT_SCHEMA;
  /**
   * ok — records содержит полное новое состояние набора; refused — операция отклонена целиком, records = null;
   * invalid_input — вход не распознан, records = null. При не-ok состояние хранилища менять нельзя.
   */
  status: HistoryStorageStatus;
  reasons: { code: string; message: string }[];
  /** Отличается ли новое состояние от переданного (новые записи, понижение retrievedAt, отсев, схлопывание). */
  changed: boolean;
  records: StoredHistoryRecord[] | null;
  counts: HistoryStorageCounts | null;
  limits: { maxRecords: number; recordsAfterExpiry: number; recordsWouldBe: number } | null;
  retention: { reportAt: string; cutoffAt: string } | null;
  /** Количество повреждённых ранее сохранённых записей по причинам (без идентификаторов); только при existing_records_invalid. */
  existingInvalid: Partial<Record<ExistingInvalidReason, number>> | null;
  /** Наличие снимков не доказывает полноту списка публикаций. Всегда false. */
  listing: { completenessProven: false };
}
