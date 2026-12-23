import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PRIVACY_EMAIL, SUPPORT_EMAIL } from '@/lib/contact';

const SRC_ROOT = path.resolve(__dirname, '..');
const ALLOWED_COM_PATHS = new Set([
  'app/(site)/privacy/page.tsx',
  'app/(site)/terms/page.tsx',
]);

function isTestFile(rel: string): boolean {
  return (
    rel.includes('/__snapshots__/') ||
    /\.(test|spec)\.(ts|tsx)$/.test(rel)
  );
}

function walk(dir: string, files: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      walk(full, files);
      continue;
    }
    files.push(full);
  }
  return files;
}

describe('contact inboxes', () => {
  it('exports the working .co addresses', () => {
    expect(SUPPORT_EMAIL).toBe('support@wanderbite.co');
    expect(PRIVACY_EMAIL).toBe('privacy@wanderbite.co');
  });

  it('keeps @wanderbite.com out of src except the two pinned legal pages', () => {
    const offenders: string[] = [];
    for (const file of walk(SRC_ROOT)) {
      const rel = path.relative(SRC_ROOT, file).split(path.sep).join('/');
      if (isTestFile(rel) || ALLOWED_COM_PATHS.has(rel)) continue;
      const text = readFileSync(file, 'utf8');
      if (/@wanderbite\.com/i.test(text)) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
  });
});
