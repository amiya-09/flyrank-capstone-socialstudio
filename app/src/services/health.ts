import type { HealthRepository } from '../repositories/healthRepository';

export interface HealthReport {
  status: 'ok' | 'degraded';
  database: 'up' | 'down';
}

export interface HealthService {
  check(): Promise<HealthReport>;
}

export function createHealthService(repo: HealthRepository): HealthService {
  return {
    async check() {
      try {
        await repo.ping();
        return { status: 'ok', database: 'up' };
      } catch {
        return { status: 'degraded', database: 'down' };
      }
    },
  };
}
