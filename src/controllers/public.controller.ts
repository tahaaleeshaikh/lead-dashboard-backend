import type { Request, Response } from 'express';
import { unsubscribe } from '../services/email.service.js';

const page = (title: string, message: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style>body{font-family:system-ui,Arial,sans-serif;background:#fafafa;color:#18181b;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:16px}
main{max-width:420px;background:#fff;border:1px solid #e4e4e7;border-radius:12px;padding:32px;text-align:center}h1{font-size:20px;margin:0 0 8px}p{color:#52525b;margin:0}</style></head>
<body><main><h1>${title}</h1><p>${message}</p></main></body></html>`;

/** One-click unsubscribe (works from the email link and from mail clients' List-Unsubscribe-Post). */
export async function unsubscribePage(req: Request, res: Response) {
  const done = await unsubscribe(String(req.params.token));
  res
    .status(done ? 200 : 400)
    .type('html')
    .send(
      done
        ? page('You are unsubscribed', 'You will not receive any more emails from us. We are sorry to see you go.')
        : page('This link is not valid', 'The unsubscribe link is invalid or incomplete. Please reply to the email and ask to be removed.'),
    );
}
