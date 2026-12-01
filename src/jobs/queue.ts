import { Agenda } from 'agenda';
import { MongoBackend } from '@agendajs/mongo-backend';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { processAnalysisJob } from './analysisJob.js';
import { processAuditJob } from './auditJob.js';
import { processContactsJob } from './contactsJob.js';

let agenda: Agenda | null = null;

/** Starts the Agenda job queue (jobs are stored in MongoDB: no Redis, no Docker). */
export async function startQueue(mongoUri = env().MONGODB_URI): Promise<Agenda> {
  const concurrency = env().AUDIT_CONCURRENCY;
  agenda = new Agenda({
    backend: new MongoBackend({ address: mongoUri, collection: 'agendaJobs' }),
    processEvery: '3 seconds',
    maxConcurrency: concurrency,
    defaultConcurrency: concurrency,
    defaultLockLifetime: 5 * 60_000,
  });

  agenda.define(
    'auditLead',
    async (job) => {
      const { auditId } = job.attrs.data as { auditId: string };
      await processAuditJob(auditId);
    },
    { concurrency, lockLimit: concurrency, lockLifetime: 5 * 60_000 },
  );

  agenda.define(
    'explainAudit',
    async (job) => {
      const { auditId } = job.attrs.data as { auditId: string };
      await processAnalysisJob(auditId);
    },
    { concurrency: 2, lockLimit: 2, lockLifetime: 5 * 60_000 },
  );

  agenda.define(
    'findContacts',
    async (job) => {
      const { leadId } = job.attrs.data as { leadId: string };
      await processContactsJob(leadId);
    },
    { concurrency: 3, lockLimit: 3, lockLifetime: 5 * 60_000 },
  );

  agenda.on('error', (err: unknown) => logger.error({ err }, 'Agenda error'));
  await agenda.start();
  logger.info({ concurrency }, 'Job queue started');
  return agenda;
}

export async function stopQueue(): Promise<void> {
  await agenda?.stop();
  agenda = null;
}

function requireAgenda(): Agenda {
  if (!agenda) throw new Error('Job queue is not running');
  return agenda;
}

export async function enqueueAuditJob(auditId: string, delayMs = 0): Promise<void> {
  const a = requireAgenda();
  if (delayMs > 0) await a.schedule(new Date(Date.now() + delayMs), 'auditLead', { auditId });
  else await a.now('auditLead', { auditId });
}

export async function cancelAuditJobs(auditIds: string[]): Promise<void> {
  const a = requireAgenda();
  for (const auditId of auditIds) await a.cancel({ name: 'auditLead', data: { auditId } });
}

export async function enqueueAnalysisJob(auditId: string, delayMs = 0): Promise<void> {
  const a = requireAgenda();
  if (delayMs > 0) await a.schedule(new Date(Date.now() + delayMs), 'explainAudit', { auditId });
  else await a.now('explainAudit', { auditId });
}

export async function enqueueContactsJob(leadId: string): Promise<void> {
  await requireAgenda().now('findContacts', { leadId });
}
