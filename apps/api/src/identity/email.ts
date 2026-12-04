import { z } from 'zod';

/** Lowercased and trimmed. Gmail dots/plus tags are kept: they are distinct addresses to SMTP. */
export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export const EmailSchema = z
  .string()
  .max(254)
  .transform(normalizeEmail)
  .pipe(z.email());

/** Default display name: the email's local part (before `@`), capped at 64 chars. */
export function displayNameFromEmail(email: string): string {
  const local = email.split('@')[0] ?? '';
  return (local || 'user').slice(0, 64);
}
