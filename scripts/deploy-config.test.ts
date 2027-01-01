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

    const app = compose.slice(0, workerStart);
    expect(app).toContain('WHATSAPP_WORKER_URL: http://worker:3100');
    expect(app).not.toContain('${WHATSAPP_WORKER_URL');
    expect(app).toContain('/api/health');
    expect(app).toContain("'${HOST_PORT:-3000}:3000'");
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
    expect(runner).toContain('USER nextjs');
    expect(runner).toContain('CMD ["node", "server.js"]');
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
