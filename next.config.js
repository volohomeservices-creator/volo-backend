/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone',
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
