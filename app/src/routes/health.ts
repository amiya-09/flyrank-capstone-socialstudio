import { Router } from 'express';
import type { HealthService } from '../services/health';

/** GET /health: 200 when the database answers, 503 when it does not. */
export function healthRouter(health: HealthService): Router {
  const router = Router();
  router.get('/health', async (_req, res) => {
    const report = await health.check();
    res.status(report.status === 'ok' ? 200 : 503).json(report);
  });
  return router;
}
