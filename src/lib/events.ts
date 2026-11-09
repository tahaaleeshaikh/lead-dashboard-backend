import { EventEmitter } from 'node:events';
import type { AuditStatus } from '../models/audit.js';

export interface AuditEvent {
  userId: string;
  auditId: string;
  leadId: string;
  status: AuditStatus;
  step: string;
  progress: number;
  healthScore?: number | null;
  error?: string;
}

/** In-process event bus used for Server-Sent Events. Events are always filtered by userId before sending. */
export const auditEvents = new EventEmitter();
auditEvents.setMaxListeners(200);

export function publishAudit(event: AuditEvent): void {
  auditEvents.emit('audit', event);
}
