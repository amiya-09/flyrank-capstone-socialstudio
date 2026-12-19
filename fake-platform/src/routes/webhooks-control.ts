import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../errors';
import { FORGE_MODES, type WebhookService } from '../services/webhooks';

const TriggerBody = z.object({ post_id: z.string().min(1) });
const ForgeBody = z.object({ post_id: z.string().min(1), mode: z.enum(FORGE_MODES) });

/**
 * Test-only webhook controls, under /__control/webhooks. No auth: this server
 * is a test double and must never be exposed outside a test environment.
 */
export function webhooksControlRouter(webhooks: WebhookService): Router {
  const router = Router();

  /** Send a real signed webhook for an existing post (with retries). 202: it runs in the background. */
  router.post('/__control/webhooks/trigger', (req, res) => {
    const { post_id } = parse(TriggerBody, req.body);
    res.status(202).json(webhooks.trigger(post_id));
  });

  /** Send one forged webhook and report the receiver's answer. */
  router.post('/__control/webhooks/forge', async (req, res) => {
    const { post_id, mode } = parse(ForgeBody, req.body);
    res.status(200).json(await webhooks.forge(post_id, mode));
  });

  /** Every delivery record with its attempts, oldest first. */
  router.get('/__control/webhooks/deliveries', (_req, res) => {
    res.json({ deliveries: webhooks.list() });
  });

  return router;
}

function parse<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
  const parsed = schema.safeParse(body ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.join('.') || 'body';
    throw new AppError(400, 'invalid_request', `${where}: ${issue?.message ?? 'invalid'}`);
  }
  return parsed.data;
}
