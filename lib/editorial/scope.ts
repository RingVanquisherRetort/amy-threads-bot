// Canonical scope for internal OHV-MCP-007 editorial modules.
// A valid scope is NOT proof of authentication or ownership.
import type { HistoryScope } from '../analytics/history-types';

export type EditorialScope = HistoryScope;
const workspacePattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const accountPattern = /^[1-9][0-9]{0,31}$/;

export function parseEditorialScope(value: unknown): EditorialScope | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  // Accept only own data properties, no getters or extra fields.
  const entries = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(entries).length !== 3 ||
      !Object.hasOwn(entries, 'workspaceId') || !Object.hasOwn(entries, 'platform') ||
      !Object.hasOwn(entries, 'accountRef')) return null;
  const workspaceId: unknown = entries.workspaceId.value;
  const platform: unknown = entries.platform.value;
  const accountRef: unknown = entries.accountRef.value;
  if (platform !== 'threads' || typeof workspaceId !== 'string' || !workspacePattern.test(workspaceId) ||
      typeof accountRef !== 'string' || !accountPattern.test(accountRef)) return null;
  return { workspaceId, platform, accountRef };
}

export function sameEditorialScope(a: EditorialScope, b: EditorialScope): boolean {
  return a.workspaceId === b.workspaceId && a.accountRef === b.accountRef && a.platform === b.platform;
}
