import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { env } from '../config/env.js';

export const EU_UK_COUNTRIES = new Set([
  'austria', 'belgium', 'bulgaria', 'croatia', 'cyprus', 'czechia', 'czech republic', 'denmark', 'estonia', 'finland', 'france', 'germany', 'greece',
  'hungary', 'ireland', 'italy', 'latvia', 'lithuania', 'luxembourg', 'malta', 'netherlands', 'poland', 'portugal', 'romania', 'slovakia', 'slovenia',
  'spain', 'sweden', 'united kingdom', 'uk', 'iceland', 'liechtenstein', 'norway',
]);

export function isEuUk(country: string | null | undefined): boolean {
  return !!country && EU_UK_COUNTRIES.has(country.trim().toLowerCase());
}

export const draftSchema = z.object({
  subject: z.string().trim().min(3).max(120),
  body: z.string().trim().min(20).max(1500),
});

export const LANGUAGE_NAME = { english: 'English', urdu: 'Urdu (in Urdu script)', roman_urdu: 'Roman Urdu (Urdu written with English letters)' } as const;
export const TONE_RULE = {
  friendly: 'Warm, friendly and conversational, like a helpful neighbour who knows websites.',
  professional: 'Polite, professional and concise, no slang.',
  short: 'Very short: 3 to 4 sentences in total, straight to the point.',
} as const;

export const EMAIL_SYSTEM = `You write short cold outreach emails from a web agency to a small business owner.
You receive facts measured by an automated audit of their website, and sometimes "mobileApp": facts from their app's store listing and user reviews.

STRICT RULES
- Mention ONLY issues that appear in the data. Never invent problems, numbers, results, guarantees or competitors.
- Under 150 words in total. Plain text only, no markdown, no bullet symbols.
- When mobileApp is present, the observation may be about the app instead (for example a low rating or what users complain about). Never claim to have used the app.
- Structure: greet by business name; ONE specific observation taken from the data; the business impact in one sentence; offer the attached free report; a soft call to action (a question, no pressure); sign off with the agency name.
- Honest subject line: no "Re:" or "Fwd:", no false urgency, no exaggeration, no ALL CAPS, no exclamation marks.
- Polite and non-accusatory. Never blame the business.
- Do NOT include an address, unsubscribe text or links. Those are added automatically.
- Write in the requested language and tone.

Return ONE JSON object only: { "subject": "...", "body": "..." }  (use \\n for line breaks inside body)`;

/** Words in the body, for the 150 word rule. */
export function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

const DECEPTIVE_SUBJECT = /^(re|fw|fwd)\s*:/i;

/** Returns a problem description if a generated draft breaks our rules (then the model is asked once more). */
export function draftProblem(d: { subject: string; body: string }, allowedWords = 170): string | null {
  if (DECEPTIVE_SUBJECT.test(d.subject.trim())) return 'The subject must not start with Re:, Fwd: or similar';
  if (/!{1,}/.test(d.subject) || (/[A-Z]{6,}/.test(d.subject) && d.subject === d.subject.toUpperCase())) return 'The subject must not use exclamation marks or all capitals';
  if (wordCount(d.body) > allowedWords) return `The body is ${wordCount(d.body)} words; it must be under 150`;
  if (/unsubscribe|https?:\/\//i.test(d.body)) return 'The body must not contain links or unsubscribe text';
  return null;
}

// ---------- unsubscribe tokens ----------
export function unsubscribeToken(email: string, userId: string): string {
  return jwt.sign({ e: email.toLowerCase(), u: userId, p: 'unsub' }, env().JWT_SECRET);
}

export function readUnsubscribeToken(token: string): { email: string; userId: string } | null {
  try {
    const p = jwt.verify(token, env().JWT_SECRET) as { e?: string; u?: string; p?: string };
    if (p.p !== 'unsub' || !p.e || !p.u) return null;
    return { email: p.e, userId: p.u };
  } catch {
    return null;
  }
}

/** Public base URL of the API used in unsubscribe links. */
export function publicApiUrl(): string {
  return env().PUBLIC_API_URL ?? `http://localhost:${env().PORT}`;
}

export interface FooterInput {
  agencyName: string;
  address: string;
  unsubscribeUrl: string;
}

/** Every email carries the business address and a working unsubscribe link (CAN-SPAM, GDPR, PECR). */
export function buildFooter(f: FooterInput): { text: string; html: string } {
  const text = `\n\n--\n${f.agencyName}\n${f.address}\n\nIf you do not want to hear from us again, unsubscribe here: ${f.unsubscribeUrl}`;
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const html = `<hr style="border:none;border-top:1px solid #e4e4e7;margin:24px 0 12px"/><p style="color:#71717a;font-size:12px;line-height:1.5;margin:0">${esc(f.agencyName)}<br/>${esc(f.address)}<br/><br/>If you do not want to hear from us again, <a href="${esc(f.unsubscribeUrl)}">unsubscribe here</a>.</p>`;
  return { text, html };
}

export function bodyToHtml(body: string): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:#18181b">${body
    .split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 14px">${esc(p).replace(/\n/g, '<br/>')}</p>`)
    .join('')}</div>`;
}
