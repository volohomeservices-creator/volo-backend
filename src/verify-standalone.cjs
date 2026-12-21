const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');

async function verify() {
  const root = path.resolve('.next/standalone');
  const app = fs.existsSync(path.join(root, 'apps/backend/server.js')) ? 'apps/backend' : '.';
  const output = path.join(root, app);
  assert(fs.existsSync(path.join(output, 'server.js')), 'Missing standalone server');
  for (const dir of ['public', '.next/static']) {
    if (fs.existsSync(dir)) fs.cpSync(dir, path.join(output, dir), { recursive: true });
  }

  // Isolate the bundle so missing packages cannot resolve from the source checkout.
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'volo-check-'));
  try {
    fs.cpSync(root, temp, { recursive: true, filter: file => !path.basename(file).startsWith('.env') });
    for (const base of new Set([temp, path.join(temp, app)])) {
      for (const pkg of ['lru-memoizer', 'jwks-rsa']) {
        const cwd = path.join(base, 'node_modules', pkg);
        if (fs.existsSync(cwd)) {
          execFileSync(process.execPath, ['--input-type=module', '-e', "await import('lru-cache')"], { cwd });
        }
      }
    }
    require('@next/env').loadEnvConfig(process.cwd());
    for (const route of ['health', 'auth/verify-firebase-token', 'worker/dashboard', 'worker/kyc', 'worker/alerts', 'worker/settlements']) {
      const mod = await require(path.join(temp, app, '.next/server/app/api', route, 'route.js'));
      await mod.routeModule.ensureUserland();
      if (route.startsWith('worker/')) {
        const response = await mod.routeModule.userland.GET(new Request('http://localhost/api/' + route));
        assert.equal(response.status, 401, route + ' must reject signed-out requests with 401');
      }
    }
    console.log('Standalone login, health and partner route checks passed.');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
verify().catch(error => { console.error(error); process.exitCode = 1; });
