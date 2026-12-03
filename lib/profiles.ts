import { BRAND } from './brand-config';

export const profiles = {
  zumer: { brand: BRAND, prompts: 'prompts' },
  ivan: {
    brand: { name: 'Голова Ивана', handle: '', site: '', founder: 'Иван' },
    prompts: 'profiles/ivan/editorial/v1',
  },
} as const;

export type ProfileId = keyof typeof profiles;
export const materials = ['brand-voice.md', 'audience-icp.md', 'castdev.md', 'content-strategy.md'] as const;
export type Material = typeof materials[number];

export function editorialPath(profile: ProfileId, material: Material) {
  if (!Object.hasOwn(profiles, profile) || !materials.includes(material)) throw new Error('Неизвестный материал');
  return profiles[profile].prompts + '/' + material;
}

export function telegramProfile(chat: number, actor: number | undefined, legacy?: string, pilot?: string): ProfileId | null {
  if (!Number.isSafeInteger(chat) || !chat || (pilot && pilot === legacy)) return null;
  if (String(chat) === legacy) return 'zumer';
  if (chat > 0 && actor === chat && String(chat) === pilot) return 'ivan';
  return null;
}
