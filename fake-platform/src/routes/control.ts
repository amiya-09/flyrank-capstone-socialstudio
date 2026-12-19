import { Router } from 'express';
import { describeFault, type FaultService } from '../services/faults';
import { reset } from '../state';

/**
 * Test-only control API. It lets a test (or the main app's e2e suite) queue
 * faults and wipe state. There is no auth: this server is a test double and
 * must never be exposed outside a test environment.
 */
export function controlRouter(faults: FaultService): Router {
  const router = Router();

  /** Queue one fault ({ type, ... }) or several ({ faults: [...] }). */
  router.post('/__control/faults', (req, res) => {
    const added = faults.queue(req.body);
    res.status(201).json({ queued: added.map(describeFault) });
  });

  /** Pending faults, in firing order. */
  router.get('/__control/faults', (_req, res) => {
    res.json({ faults: faults.list().map(describeFault) });
  });

  /** Drop pending faults; keep tokens, posts and idempotency keys. */
  router.delete('/__control/faults', (_req, res) => {
    faults.clear();
    res.status(204).end();
  });

  /** Wipe all state: tokens, posts, idempotency keys, faults, held requests, webhook deliveries. */
  router.post('/__control/reset', (_req, res) => {
    reset();
    res.status(204).end();
  });

  return router;
}
