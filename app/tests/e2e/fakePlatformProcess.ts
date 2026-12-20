import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { resolve } from 'node:path';

/**
 * Starts the REAL fake platform (/fake-platform) as a separate process, the
 * same way it runs in development. The app shares no code with it: the two
 * only talk over HTTP, exactly like the app and a real platform would.
 */
const FAKE_PLATFORM_DIR = resolve(__dirname, '../../../fake-platform');

export const CLIENT_ID = 'e2e-client';
export const CLIENT_SECRET = 'e2e-client-secret';

export interface FakePlatform {
  baseUrl: string;
  stop(): Promise<void>;
}

async function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const srv = createServer();
    srv.once('error', fail);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => done(port));
    });
  });
}

export interface StartOptions {
  /** Where the platform sends delivery webhooks. Omit to turn them off. */
  webhookUrl?: string;
  webhookSecret?: string;
}

export async function startFakePlatform(options: StartOptions = {}): Promise<FakePlatform> {
  const tsx = resolve(FAKE_PLATFORM_DIR, 'node_modules/.bin/tsx');
  if (!existsSync(tsx)) {
    throw new Error('The e2e tests start /fake-platform. Run `npm install` in /fake-platform first.');
  }
  const port = await freePort();
  const child: ChildProcess = spawn(tsx, ['src/server.ts'], {
    cwd: FAKE_PLATFORM_DIR,
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      CLIENT_ID,
      CLIENT_SECRET,
      TOKEN_TTL_SECONDS: '3600',
      WEBHOOK_URL: options.webhookUrl ?? '', // empty = webhooks off
      WEBHOOK_SECRET: options.webhookSecret ?? '',
      WEBHOOK_RETRY_BASE_MS: '100',
    },
    stdio: 'ignore',
  });
  const baseUrl = `http://127.0.0.1:${port}`;

  // Wait until it answers (any HTTP answer means it is up).
  const deadline = Date.now() + 20_000;
  for (;;) {
    try {
      await fetch(`${baseUrl}/__control/faults`);
      break;
    } catch {
      if (Date.now() > deadline || child.exitCode !== null) {
        child.kill('SIGKILL');
        throw new Error('fake platform did not start');
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  return {
    baseUrl,
    stop: () =>
      new Promise<void>((done) => {
        if (child.exitCode !== null) return done();
        child.once('exit', () => done());
        child.kill('SIGTERM');
      }),
  };
}
