/**
 * Local stand-ins for Claude and an SMTP server, used to try Phase 2 end to end without real keys:
 *
 *   npm run dev:fake        (prints the env values to put in backend/.env)
 *
 * Claude answers are canned (but follow the real API shape) and every email that is "sent" is printed to this window.
 * NEVER use this for real outreach.
 */
import http from 'node:http';
import { SMTPServer } from 'smtp-server';

const CLAUDE_PORT = Number(process.env.FAKE_CLAUDE_PORT ?? 4900);
const SMTP_PORT = Number(process.env.FAKE_SMTP_PORT ?? 4901);

const claude = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : {};
    const system: string = body.system ?? '';
    let text: string;
    if (system.includes('cold outreach emails')) {
      text = JSON.stringify({
        subject: 'A quick note about your website',
        body: 'Hello,\n\nWhile looking at your website I noticed a few things that may be costing you customers, for example pages that are hard for Google to find.\n\nI put together a free PDF report that explains each one in plain words. Would you like me to walk you through it?\n\nBest regards',
      });
    } else {
      const user = JSON.parse(String(body.messages?.[0]?.content ?? '{}')) as { issues?: { id: string; title: string }[] };
      const issues = user.issues ?? [];
      text = JSON.stringify({
        summary: 'The website is online and works, but it is missing a few basics that help customers and Google find it.',
        topPriorities: issues.slice(0, 3).map((i) => ({ issueId: i.id, reason: 'This is quick to fix and has a clear benefit.' })),
        leadScoreReason: 'There are several fixable problems, which makes this business a good prospect.',
        issues: issues.map((i) => ({ id: i.id, explanation: `In simple words: ${i.title.toLowerCase()}.`, impact: 'It can cost the business visitors and enquiries.' })),
      });
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ content: [{ type: 'text', text }], usage: { input_tokens: 900, output_tokens: 400 } }));
  });
});
claude.listen(CLAUDE_PORT, '127.0.0.1');

const smtp = new SMTPServer({
  authOptional: true,
  disabledCommands: ['STARTTLS'],
  allowInsecureAuth: true,
  onData(stream, session, cb) {
    let raw = '';
    stream.on('data', (c) => (raw += c.toString()));
    stream.on('end', () => {
      const subject = /^Subject: (.*)$/m.exec(raw)?.[1];
      console.log(`[fake smtp] email to ${session.envelope.rcptTo.map((r) => r.address).join(', ')} | subject: ${subject} | ${raw.length} bytes${raw.includes('application/pdf') ? ' | PDF attached' : ''}`);
      cb();
    });
  },
});
smtp.listen(SMTP_PORT, '127.0.0.1');

console.log(`Fake Claude on http://127.0.0.1:${CLAUDE_PORT}, fake SMTP on 127.0.0.1:${SMTP_PORT}\n`);
console.log('Put this in backend/.env and restart the API:\n');
console.log(`ANTHROPIC_API_KEY=sk-ant-fake-local\nANTHROPIC_BASE_URL=http://127.0.0.1:${CLAUDE_PORT}\nSMTP_HOST=127.0.0.1\nSMTP_PORT=${SMTP_PORT}\nEMAIL_FROM_ADDRESS=outreach@local.test\n`);
setInterval(() => undefined, 1 << 30);
