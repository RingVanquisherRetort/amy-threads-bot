import { z } from 'zod';
import { parseEditorialScope } from './scope';

const origin = z.enum(['owner', 'observed', 'inferred']);
function sourced<T extends z.ZodTypeAny>(value: T) {
  return z.object({ origin, value }).strict();
}
const text = z.string().min(1).max(2000).refine(v => !!v.trim());
const item = z.string().min(1).max(200).refine(v => !!v.trim());
const list = (entry: z.ZodType<string>) => sourced(z.array(sourced(entry)).max(20)).nullable();
const scalar = sourced(text).nullable();

export const profileBody = z.object({
  displayName: scalar, positioning: scalar, audience: scalar, goals: list(item), voice: scalar,
  language: sourced(z.string().regex(/^[a-z]{2,3}(-[A-Z]{2})?$/)).nullable(),
  topics: list(item), avoidTopics: list(item),
  formats: list(z.enum(['text', 'thread', 'poll', 'image', 'carousel', 'video'])), ctaPolicy: scalar,
}).strict();

export function hasInference(body: z.infer<typeof profileBody>): boolean {
  return Object.values(body).some(field => field && (field.origin === 'inferred' ||
    (Array.isArray(field.value) && field.value.some(entry => entry.origin === 'inferred'))));
}

export const revision = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
export const utc = z.string().datetime().refine(value => {
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19);
});
export const profileVersion = z.object({
  schema: z.literal('ohv.editorial.profile/1'),
  scope: z.unknown().transform((v, ctx) => {
    const scope = parseEditorialScope(v);
    if (scope) return scope;
    ctx.addIssue({ code: 'custom', message: 'invalid scope' });
    return z.NEVER;
  }),
  revision, updatedAt: utc, confirmed: profileBody.refine(v => !hasInference(v)).nullable(),
  proposed: profileBody.nullable(),
}).strict().refine(v => v.confirmed !== null || v.proposed !== null);
