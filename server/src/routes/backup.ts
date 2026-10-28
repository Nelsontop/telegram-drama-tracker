import type { FastifyInstance, FastifyRequest } from 'fastify';
import { bodyObject, idParam, optionalString } from '../lib/validate.ts';
import {
  createBackup,
  getBackupDetail,
  getMaintenanceState,
  listBackups,
  verifyBackup,
} from '../services/backup.ts';

/**
 * VS09 backup routes (contract §7).
 *
 * - POST /api/backup             maintenance window + VACUUM INTO snapshot + manifest
 * - GET  /api/backups            history (+ current maintenance state)
 * - GET  /api/backups/:id        manifest + supported restore steps
 * - POST /api/backups/:id/verify re-hash every manifest file
 */

interface IdParams {
  id?: string;
}

export function register(app: FastifyInstance): void {
  app.post('/api/backup', async (request: FastifyRequest) => {
    const body = bodyObject(request.body ?? {});
    const notes = optionalString(body, 'notes', { max: 500 });
    const result = await createBackup({ notes: notes ?? null });
    return { backup: result.backup, maintenance: getMaintenanceState() };
  });

  app.get('/api/backups', async () => {
    return { backups: listBackups(), maintenance: getMaintenanceState() };
  });

  app.get('/api/backups/:id', async (request: FastifyRequest) => {
    const params = request.params as IdParams;
    return getBackupDetail(idParam(params.id));
  });

  app.post('/api/backups/:id/verify', async (request: FastifyRequest) => {
    const params = request.params as IdParams;
    return verifyBackup(idParam(params.id));
  });
}
