import { Router, type Response } from 'express';
import { AppError } from '../errors';
import { state } from '../state';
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

/**
 * Step 5. Write the HTTP response. A replay gets "Idempotent-Replayed: true".
 * A "timeout" fault sends nothing: see holdThenDrop().
 */
export function respond(res: Response, result: PublishResult): void {
  if (result.hangMs !== undefined) {
    holdThenDrop(res, result.hangMs);
    return;
  }
  if (result.replayed) res.set('Idempotent-Replayed', 'true');
  res.status(result.status).json(result.body);
}

/**
 * Simulates a platform that never answers: keep the connection open for
 * `ms`, then destroy the socket without writing a status line. The client
 * sees its own timeout (or a reset) and cannot tell whether the post exists.
 * reset() cancels every held request, so tests never leak open handles.
 */
function holdThenDrop(res: Response, ms: number): void {
  const socket = res.req.socket;
  const hung = {
    cancel() {
      clearTimeout(timer);
      state.hungRequests.delete(hung);
      socket.destroy();
    },
  };
  const timer = setTimeout(() => hung.cancel(), ms);
  state.hungRequests.add(hung);
  // Client gave up first: stop the timer, nothing left to drop.
  socket.once('close', () => {
    clearTimeout(timer);
    state.hungRequests.delete(hung);
  });
}
