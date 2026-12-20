import { Router } from 'express';
import type { WebhookService } from '../services/webhookService';

/**
 * POST /webhooks/platform  delivery webhooks from the social platform.
 *
 * Not behind user authentication: the caller is the platform, and it proves
 * that with the HMAC signature instead. req.body is the raw Buffer (see
 * app.ts), because the signature covers the exact bytes that were sent.
 * A verified webhook always gets 200, even a duplicate, so the platform stops retrying.
 */
export function webhooksRouter(webhooks: WebhookService): Router {
  const router = Router();

  router.post('/webhooks/platform', async (req, res) => {
    const { outcome } = await webhooks.receive(req.body, {
      webhookId: req.get('x-webhook-id'),
      timestamp: req.get('x-webhook-timestamp'),
      signature: req.get('x-webhook-signature'),
    });
    res.status(200).json({ received: true, outcome });
  });

  return router;
}
