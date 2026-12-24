// Hostinger starts this file from the source directory. Next supplies the server.
const { existsSync } = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '.next', 'standalone');
const entry = [path.join(root, 'apps/backend/server.js'), path.join(root, 'server.js')].find(file => existsSync(file));
if (!entry) throw new Error('Missing production server. Run npm run build first.');
process.env.PORT ||= '5001';
process.env.HOSTNAME = '0.0.0.0';
process.env.VOLO_PHOTO_CLEANUP ??= '1';
process.env.VOLO_INSTANT_EXPIRY ??= '1';
require(entry);
