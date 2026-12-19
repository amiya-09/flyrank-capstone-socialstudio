import { z } from 'zod';
import { AppError } from '../errors';
import { randomId } from '../lib/random';
import { PLATFORMS, state, type Fault, type FaultAction, type FaultStage, type Platform } from '../state';

/**
 * Fault injection. Tests queue faults through the control API; the publish
 * flow calls take() between its steps, and the first queued fault that
 * matches the stage and platform fires.
 *
 *   authenticate -> [after_authenticate] -> validate -> [after_validate]
 *     -> checkIdempotency -> createPost -> [after_create] -> respond
 *
 * Stage choice matters for idempotency:
 * - after_authenticate / after_validate fire before the key is recorded, so a
 *   retry with the same key runs the publish for real.
 * - after_create fires after the post exists and its 201 is stored for the
 *   key, so a retry with the same key gets the original post replayed.
 */

export const FAULT_STAGES = ['after_authenticate', 'after_validate', 'after_create'] as const satisfies readonly FaultStage[];

const DEFAULT_STAGE: Record<FaultAction['type'], FaultStage> = {
  rate_limit: 'after_authenticate',
  server_error: 'after_validate',
  timeout: 'after_create',
};

const common = {
  stage: z.enum(FAULT_STAGES).optional(),
  count: z.number().int().min(1).max(1000).default(1),
  platform: z.enum(PLATFORMS).optional(),
};

const FaultInputSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('rate_limit'),
    retry_after_seconds: z.number().int().min(0).max(3600).default(1),
    ...common,
  }),
  z.strictObject({
    type: z.literal('server_error'),
    status: z.union([z.literal(500), z.literal(502), z.literal(503), z.literal(504)]).default(503),
    ...common,
  }),
  z.strictObject({
    type: z.literal('timeout'),
    hang_ms: z.number().int().min(0).max(300_000).default(30_000),
    ...common,
  }),
]);

const FaultListSchema = z.strictObject({ faults: z.array(FaultInputSchema).min(1).max(100) });

type FaultInput = z.infer<typeof FaultInputSchema>;

function toFault(input: FaultInput): Fault {
  const base = {
    id: randomId('fault', 8),
    stage: input.stage ?? DEFAULT_STAGE[input.type],
    remaining: input.count,
    ...(input.platform ? { platform: input.platform } : {}),
  };
  switch (input.type) {
    case 'rate_limit':
      return { ...base, type: 'rate_limit', retryAfterSeconds: input.retry_after_seconds };
    case 'server_error':
      return { ...base, type: 'server_error', status: input.status };
    case 'timeout':
      return { ...base, type: 'timeout', hangMs: input.hang_ms };
  }
}

/** The JSON shape the control API returns for a fault. */
export function describeFault(fault: Fault) {
  const out: Record<string, unknown> = {
    id: fault.id,
    type: fault.type,
    stage: fault.stage,
    remaining: fault.remaining,
    platform: fault.platform ?? null,
  };
  if (fault.type === 'rate_limit') out.retry_after_seconds = fault.retryAfterSeconds;
  if (fault.type === 'server_error') out.status = fault.status;
  if (fault.type === 'timeout') out.hang_ms = fault.hangMs;
  return out;
}

export type FaultService = ReturnType<typeof createFaultService>;

export function createFaultService() {
  /** Validates and appends faults to the queue, in the given order. */
  function queue(body: unknown): Fault[] {
    // One fault ({ type, ... }) or a list ({ faults: [...] }). Picking the
    // schema up front (instead of z.union) keeps the error message precise.
    const isList = typeof body === 'object' && body !== null && 'faults' in body;
    const parsed = isList
      ? FaultListSchema.safeParse(body)
      : FaultInputSchema.transform((fault) => ({ faults: [fault] })).safeParse(body ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue?.path.join('.') || 'body';
      throw new AppError(400, 'invalid_request', `${where}: ${issue?.message ?? 'invalid'}`);
    }
    const added = parsed.data.faults.map(toFault);
    state.faults.push(...added);
    return added;
  }

  function list(): Fault[] {
    return [...state.faults];
  }

  function clear(): void {
    state.faults.length = 0;
  }

  /**
   * Consumes one firing of the first queued fault for this stage and
   * platform, or returns undefined. Synchronous, so two concurrent requests
   * can never both take the last firing of a fault.
   */
  function take(stage: FaultStage, platform: Platform): FaultAction | undefined {
    const index = state.faults.findIndex(
      (f) => f.stage === stage && (f.platform === undefined || f.platform === platform),
    );
    if (index === -1) return undefined;
    const fault = state.faults[index]!;
    fault.remaining -= 1;
    if (fault.remaining <= 0) state.faults.splice(index, 1);
    return actionOf(fault);
  }

  return { queue, list, clear, take };
}

function actionOf(fault: Fault): FaultAction {
  switch (fault.type) {
    case 'rate_limit':
      return { type: 'rate_limit', retryAfterSeconds: fault.retryAfterSeconds };
    case 'server_error':
      return { type: 'server_error', status: fault.status };
    case 'timeout':
      return { type: 'timeout', hangMs: fault.hangMs };
  }
}

/** The error a rate_limit or server_error fault turns into. */
export function faultError(action: Exclude<FaultAction, { type: 'timeout' }>): AppError {
  if (action.type === 'rate_limit') {
    return new AppError(429, 'rate_limited', 'Too many requests (injected fault)', {
      'Retry-After': String(action.retryAfterSeconds),
    });
  }
  const code = { 500: 'internal_error', 502: 'bad_gateway', 503: 'service_unavailable', 504: 'gateway_timeout' }[
    action.status
  ];
  return new AppError(action.status, code, `Injected ${action.status} fault`);
}
