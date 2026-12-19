import { Router, type Response } from 'express';
import { AppError } from '../errors';
import { isPlatform, type PublishResult, type PublishService } from '../services/publish';

/** POST /v1/:platform/posts, where platform is "instagram" or "x". */
export function postsRouter(publish: PublishService): Router {
  const router = Router();

  router.post('/v1/:platform/posts', async (req, res) => {
    const platform = req.params.platform;
    if (!isPlatform(platform)) throw new AppError(404, 'not_found', 'Unknown platform');

    const result = await publish.publish({
      platform,
      authorization: req.get('authorization'),
      idempotencyKey: req.headers['idempotency-key'],
      body: req.body,
    });
    respond(res, result);
  });

  return router;
}

/** Step 5. Write the HTTP response. A replay gets "Idempotent-Replayed: true". */
export function respond(res: Response, result: PublishResult): void {
  if (result.replayed) res.set('Idempotent-Replayed', 'true');
  res.status(result.status).json(result.body);
}
