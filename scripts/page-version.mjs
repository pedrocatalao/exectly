// Before a deploy (npm's "predeploy"): writes public/version.txt, a fingerprint of the page's files, so an
// open page can tell that a newer one is live (public/js/version.js). A deploy that only changes the Worker
// leaves it the same.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';

const dir = new URL('../public/', import.meta.url);
const hash = createHash('sha256');
const files = readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((f) => f.isFile() && f.name !== 'version.txt' && f.name !== '.DS_Store')
  .map((f) => `${f.parentPath}/${f.name}`)
  .sort();
for (const f of files) hash.update(`${f.slice(f.indexOf('/public/'))}\0`).update(readFileSync(f)).update('\0');
const version = hash.digest('hex');
writeFileSync(new URL('version.txt', dir), `${version}\n`);
console.log(`Page version ${version.slice(0, 12)}, ${files.length} files`);
