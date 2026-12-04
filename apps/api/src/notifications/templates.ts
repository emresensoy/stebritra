import { z } from 'zod';

export interface RenderedEmail {
  subject: string;
  text: string;
}

const MagicLinkData = z.object({ url: z.url(), expiresAt: z.iso.datetime() });
export type MagicLinkData = z.infer<typeof MagicLinkData>;

export const TEMPLATES = {
  'magic-link': (raw: unknown): RenderedEmail => {
    const d = MagicLinkData.parse(raw);
    return {
      subject: 'Your SteBriTra sign-in link',
      text: [
        'Use this link to sign in to SteBriTra:',
        '',
        d.url,
        '',
        'The link works once and expires in 15 minutes.',
        'If you did not ask to sign in, you can ignore this email.',
        '',
        '— SteBriTra',
      ].join('\n'),
    };
  },
} as const;

export type TemplateName = keyof typeof TEMPLATES;

export function renderEmail(template: string, data: unknown): RenderedEmail {
  if (!Object.hasOwn(TEMPLATES, template)) throw new Error(`unknown email template: ${template}`);
  return TEMPLATES[template as TemplateName](data);
}

/** When a template's content stops being useful (e.g. an expired sign-in link), do not send it. */
export function isExpired(template: string, data: unknown, now: Date): boolean {
  if (template !== 'magic-link') return false;
  const parsed = MagicLinkData.safeParse(data);
  return parsed.success && new Date(parsed.data.expiresAt) <= now;
}
