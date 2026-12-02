import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Resolve a spawn-safe Auggie entry for the SDK.
 * On Windows, `auggie` is typically a `.cmd` shim which cannot be spawned
 * without a shell; point at the Node entry (`auggie-v2.mjs`) instead.
 */
export function resolveAuggiePath(configured: string): string {
  const trimmed = (configured || 'auggie').trim();
  if (trimmed !== 'auggie' && trimmed !== 'auggie.cmd') {
    return trimmed;
  }

  const candidates: string[] = [];

  // Global npm install (Windows)
  if (process.env.APPDATA) {
    candidates.push(
      path.join(
        process.env.APPDATA,
        'npm',
        'node_modules',
        '@augmentcode',
        'auggie',
        'auggie-v2.mjs',
      ),
    );
  }

  // Global npm install (Unix-style prefixes)
  const home = os.homedir();
  candidates.push(
    path.join(home, '.npm-global', 'lib', 'node_modules', '@augmentcode', 'auggie', 'auggie-v2.mjs'),
    path.join('/opt/homebrew/lib/node_modules/@augmentcode/auggie/auggie-v2.mjs'),
    path.join('/usr/local/lib/node_modules/@augmentcode/auggie/auggie-v2.mjs'),
    path.join('/usr/lib/node_modules/@augmentcode/auggie/auggie-v2.mjs'),
  );

  // Local project install
  candidates.push(
    path.join(process.cwd(), 'node_modules', '@augmentcode', 'auggie', 'auggie-v2.mjs'),
  );

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      // SDK splits auggiePath on whitespace: first token = command, rest = args.
      return `node ${candidate}`;
    }
  }

  return trimmed;
}
