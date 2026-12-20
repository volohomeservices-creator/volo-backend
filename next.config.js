/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone',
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
