import { Router } from 'express';
import type { CampaignService } from '../services/campaignService';

/**
 * POST /v1/campaigns      create a campaign (needs Idempotency-Key)
 * GET  /v1/campaigns/:id  the campaign and the status of each post
 *
 * HTTP only: read the request, call the service, send what it returns.
 * Expects authenticateUser to have set res.locals.userId.
 */
export function campaignsRouter(campaigns: CampaignService): Router {
  const router = Router();

  router.post('/v1/campaigns', async (req, res) => {
    const result = await campaigns.create(res.locals.userId as string, req.get('idempotency-key'), req.body);
    if (result.replayed) res.set('Idempotent-Replayed', 'true');
    res.status(result.status).json(result.body);
  });

  router.get('/v1/campaigns/:id', async (req, res) => {
    res.status(200).json(await campaigns.get(res.locals.userId as string, req.params.id));
  });

  return router;
}
