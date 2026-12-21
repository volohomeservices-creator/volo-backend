const path = require('node:path');
const workspaceRoot = path.resolve(__dirname, '../..');
const inWorkspace = require('node:fs').existsSync(path.join(workspaceRoot, 'apps/backend/package.json'));

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone',
  outputFileTracingRoot: inWorkspace ? workspaceRoot : __dirname,
  // Firebase Admin can load the ESM entry points even when tracing finds only CommonJS.
  outputFileTracingIncludes: {
    '/*': ['node_modules', '../../node_modules'].flatMap(root =>
      ['lru-memoizer', 'jwks-rsa'].map(pkg =>
        `${root}/${pkg}/node_modules/lru-cache/dist/esm/**/*`
      )
    ),
  },
  compress: true,
  transpilePackages: ['@volo/shared-lib', '@volo/shared-types'],
  serverExternalPackages: ['firebase-admin', 'nodemailer'],
  async rewrites() {
    return [
      // Older Android builds use this prefix. The same worker route enforces authentication.
      { source: '/api/Partners/:path*', destination: '/api/worker/:path*' },
      {
        source: '/health',
        destination: '/api/health',
      },
      {
        source: '/',
        destination: '/api/health',
      },
    ];
  },
  webpack: (config, { isServer }) => {
    return config;
  },
  turbopack: {},
};

module.exports = nextConfig;
