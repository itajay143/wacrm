import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');

function envExampleNames(): Set<string> {
  const names = new Set<string>();
  for (const match of read('.env.example').matchAll(
    /^#?\s*([A-Z][A-Z0-9_]+)=/gm
  )) {
    names.add(match[1]);
  }
  return names;
}

function workerConfigEnvNames(): Set<string> {
  const source = read('worker/config.ts');
  return new Set(
    [...source.matchAll(/\benv\.([A-Z][A-Z0-9_]+)\b/g)].map((m) => m[1])
  );
}

function dockerfileStage(name: string): string {
  const dockerfile = read('Dockerfile');
  const re = new RegExp(
    `^FROM .* AS ${name}\\n([\\s\\S]*?)(?=^FROM |(?![\\s\\S]))`,
    'm'
  );
  return re.exec(dockerfile)?.[1] ?? '';
}

describe('deployment configuration', () => {
  it('documents every worker env var in .env.example', () => {
    const documented = envExampleNames();
    const missing = [...workerConfigEnvNames()].filter(
      (name) => !documented.has(name)
    );
    expect(missing).toEqual([]);
  });

  it('documents worker tuning vars and the reverse-proxy IP header in .env.example', () => {
    const documented = envExampleNames();
    for (const name of [
      'WHATSAPP_AUTH_SCHEMA',
      'WHATSAPP_SESSION_LEASE_SECONDS',
      'WHATSAPP_COMMAND_POLL_MS',
      'WHATSAPP_QUEUE_POLL_MS',
      'WHATSAPP_EVENT_MAX_ATTEMPTS',
      'WHATSAPP_MESSAGE_CACHE_TTL_HOURS',
      'WHATSAPP_MESSAGE_CACHE_MAX_ROWS',
      'WHATSAPP_MESSAGE_CACHE_MAX_BYTES',
      'WHATSAPP_MESSAGE_CACHE_CLEANUP_MS',
      'WHATSAPP_MEDIA_CONCURRENCY',
      'WHATSAPP_PENDING_REACTION_SWEEP_MS',
      'TRUSTED_CLIENT_IP_HEADER',
    ]) {
      expect(documented.has(name), name).toBe(true);
    }
    expect(read('src/lib/rate-limit.ts')).toContain('TRUSTED_CLIENT_IP_HEADER');
  });

  it('keeps the worker service internal-only, healthy-gated and opt-in', () => {
    const compose = read('docker-compose.yml');
    const workerStart = compose.indexOf('\n  worker:\n');
    expect(workerStart).toBeGreaterThan(-1);
    const worker = compose.slice(workerStart);
    expect(worker).toMatch(/profiles:\s*\[['"]whatsapp-web['"]\]/);
    expect(worker).toContain('target: worker');
    expect(worker).not.toMatch(/\bports:/);
    expect(worker).toContain('WHATSAPP_WORKER_HOST: 0.0.0.0');
    expect(worker).toContain('WHATSAPP_WORKER_PORT: 3100');
    expect(worker).toContain('WHATSAPP_APP_URL: http://app:3000');
    expect(worker).not.toContain('${WHATSAPP_APP_URL');
    expect(worker).toMatch(
      /ENABLE_EMBEDDED_WHATSAPP_WORKER:\s*['"]?false['"]?/
    );
    expect(worker).toContain('condition: service_healthy');
    expect(worker).toContain('127.0.0.1:3100/health');
    expect(worker).toContain('WHATSAPP_WORKER_SECRET');
    expect(worker).not.toMatch(/\bvolumes:/);
    expect(worker).toMatch(/stop_grace_period:\s*30s/);
    expect(worker).toContain('restart: unless-stopped');

    const app = compose.slice(0, workerStart);
    expect(app).toContain('WHATSAPP_WORKER_URL: http://worker:3100');
    expect(app).not.toContain('${WHATSAPP_WORKER_URL');
    expect(app).toContain('/api/health');
    expect(app).toContain("'${HOST_PORT:-3000}:3000'");
    expect(app).toMatch(/stop_grace_period:\s*30s/);
    expect(app).toContain('restart: unless-stopped');
  });

  it('ships the worker and app runtime stages in the Dockerfile', () => {
    for (const stage of [
      'deps',
      'builder',
      'runner',
      'worker-deps',
      'worker-builder',
      'worker',
    ]) {
      expect(dockerfileStage(stage), stage).not.toBe('');
    }

    const dockerfile = read('Dockerfile');
    for (const match of dockerfile.matchAll(/^FROM\s+(\S+)\s+AS\s+(\S+)$/gm)) {
      expect(match[1], match[2]).toBe('node:22-alpine');
    }

    const worker = dockerfileStage('worker');
    expect(worker).toContain(
      'COPY --from=worker-deps --chown=worker:worker /app/node_modules ./node_modules'
    );
    expect(worker).toContain(
      'COPY --from=worker-builder --chown=worker:worker /app/dist/worker ./dist/worker'
    );
    expect(worker).toContain('COPY --chown=worker:worker package.json ./');
    expect(worker).toContain('USER worker');
    expect(worker).toContain('CMD ["node", "dist/worker/index.mjs"]');
    expect(worker).not.toMatch(/ENCRYPTION_KEY|SUPABASE_SERVICE_ROLE_KEY|META_APP_SECRET/);

    expect(dockerfileStage('worker-deps')).toContain('RUN npm ci --omit=dev');
    expect(dockerfileStage('worker-builder')).toContain(
      'COPY --from=deps /app/node_modules ./node_modules'
    );
    expect(dockerfileStage('worker-builder')).toContain(
      'RUN npm run worker:build'
    );

    const runner = dockerfileStage('runner');
    expect(runner).toContain('/app/.next/standalone ./');
    expect(runner).toContain('/app/.next/static ./.next/static');
    expect(runner).toContain('/app/public ./public');
    expect(runner).toContain(
      '/app/scripts/verify-whatsapp-web.mjs ./scripts/verify-whatsapp-web.mjs'
    );
    expect(runner).toContain('USER nextjs');
    expect(runner).toContain('CMD ["node", "server.js"]');
    expect(runner).not.toMatch(/ENCRYPTION_KEY|SUPABASE_SERVICE_ROLE_KEY|META_APP_SECRET/);

    const builder = dockerfileStage('builder');
    for (const arg of [
      'NEXT_PUBLIC_SUPABASE_URL',
      'NEXT_PUBLIC_SUPABASE_ANON_KEY',
      'NEXT_PUBLIC_SITE_URL',
      'NEXT_PUBLIC_APP_LOCALE',
    ]) {
      expect(builder).toContain(`ARG ${arg}`);
    }
    expect(builder).not.toMatch(
      /ARG\s+(?:SUPABASE_SERVICE_ROLE_KEY|ENCRYPTION_KEY|META_APP_SECRET|WHATSAPP_WORKER_SECRET)\b/
    );
  });

  it('documents every env var the app and worker read in .env.example', () => {
    const documented = envExampleNames();
    for (const name of [
      'ENABLE_EMBEDDED_WHATSAPP_WORKER',
      'WHATSAPP_WORKER_URL',
      'WHATSAPP_WORKER_SECRET',
      'WHATSAPP_WORKER_PORT',
      'WHATSAPP_WORKER_HOST',
      'WHATSAPP_WORKER_ID',
      'WHATSAPP_WORKER_LOG_LEVEL',
      'WHATSAPP_APP_URL',
      'WHATSAPP_ENFORCE_24H_WINDOW',
      'WHATSAPP_SEND_RATE_PER_SEC',
      'WHATSAPP_SEND_BURST',
      'SUPABASE_DB_URL',
      'SUPABASE_URL',
      'SUPABASE_SERVICE_ROLE_KEY',
      'ENCRYPTION_KEY',
      'ENCRYPTION_KEYS',
      'TRUSTED_CLIENT_IP_HEADER',
    ]) {
      expect(documented.has(name), name).toBe(true);
    }
    // The app-side 24h kill switch is read through an env object, not
    // process.env directly — make sure it stays documented and wired.
    expect(read('src/lib/whatsapp/session-window.ts')).toContain(
      'WHATSAPP_ENFORCE_24H_WINDOW'
    );
    // Compose pins the internal URLs, so the template must explain the
    // embedded-mode override.
    expect(read('.env.example')).toContain(
      'WHATSAPP_WORKER_URL=http://127.0.0.1:3100'
    );
  });

  it('excludes secrets and build noise from the Docker build context', () => {
    const lines = read('.dockerignore')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    expect(lines).toContain('.env*');
    expect(lines).toContain('!.env.example');
    expect(lines).toContain('node_modules');
    expect(lines).toContain('.next');
    expect(lines).toContain('.git');
    expect(lines).not.toContain('src');
    expect(lines).not.toContain('worker');
    expect(lines).not.toContain('messages');
    expect(lines).not.toContain('public');
  });
});
