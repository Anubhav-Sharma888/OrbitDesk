#!/usr/bin/env node
// Generates an ES256 (P-256) VAPID keypair for ₹0 Web Push notifications on OrbitDesk Edge.
// Usage: node scripts/generate-vapid.mjs [--json]
import { generateKeyPairSync } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export function createVapidKeyPairNode() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pubJwk = publicKey.export({ format: 'jwk' });
  const privJwk = privateKey.export({ format: 'jwk' });
  const x = Buffer.from(pubJwk.x, 'base64url');
  const y = Buffer.from(pubJwk.y, 'base64url');
  if (x.length !== 32 || y.length !== 32 || typeof privJwk.d !== 'string') {
    throw new Error('Unexpected P-256 JWK key export');
  }
  const uncompressed = Buffer.concat([Buffer.from([0x04]), x, y]);
  return {
    publicKey: uncompressed.toString('base64url'),
    privateKey: privJwk.d,
  };
}

const isMain = Boolean(process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href);
if (isMain) {
  const pair = createVapidKeyPairNode();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(pair, null, 2));
  } else {
    console.log('# OrbitDesk Web Push VAPID Keys (ES256 / P-256)');
    console.log('# Keep VAPID_PRIVATE_KEY secret! Upload via Cloudflare Wrangler Secrets:\n');
    console.log(`VAPID_PUBLIC_KEY=${pair.publicKey}`);
    console.log(`VAPID_PRIVATE_KEY=${pair.privateKey}\n`);
    console.log('# Next steps (PowerShell):');
    console.log('#   wrangler secret put VAPID_PUBLIC_KEY');
    console.log('#   wrangler secret put VAPID_PRIVATE_KEY');
    console.log('#   wrangler secret put VAPID_SUBJECT   # e.g. mailto:you@example.com');
  }
}
