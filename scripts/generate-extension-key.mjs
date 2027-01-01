import { generateKeyPairSync, createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifestPath = resolve(root, 'extension/public/manifest.json');
const keysDir = resolve(root, 'keys');
const privateKeyPath = resolve(keysDir, 'extension-private.pem');

export function extensionIdFromBase64Key(base64Key) {
  const der = Buffer.from(base64Key, 'base64');
  const hash = createHash('sha256').update(der).digest();
  let id = '';
  for (let i = 0; i < 16; i++) {
    id += String.fromCharCode(97 + (hash[i] >> 4));
    id += String.fromCharCode(97 + (hash[i] & 0x0f));
  }
  return id;
}

export function ensureExtensionKey({ force = false } = {}) {
  mkdirSync(keysDir, { recursive: true });
  mkdirSync(dirname(manifestPath), { recursive: true });
  let manifest = existsSync(manifestPath)
    ? JSON.parse(readFileSync(manifestPath, 'utf8'))
    : {};

  if (!force && manifest.key) {
    const id = extensionIdFromBase64Key(manifest.key);
    writeFileSync(resolve(keysDir, 'extension-id.txt'), id + '\n');
    return { key: manifest.key, extensionId: id };
  }

  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const base64Key = Buffer.from(publicKey).toString('base64');
  writeFileSync(privateKeyPath, privateKey, { mode: 0o600 });
  manifest.key = base64Key;
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  const extensionId = extensionIdFromBase64Key(base64Key);
  writeFileSync(resolve(keysDir, 'extension-id.txt'), extensionId + '\n');
  return { key: base64Key, extensionId };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const force = process.argv.includes('--force');
  const { extensionId } = ensureExtensionKey({ force });
  console.log('Extension ID:', extensionId);
}
