const esbuild = require('esbuild');
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const tests = [
  'src/modelProfiles.test.ts',
  'src/autoRouter.test.ts',
  'src/autoMemory.test.ts',
];

const outDir = path.join(__dirname, '..', 'dist');
fs.mkdirSync(outDir, { recursive: true });

for (const entry of tests) {
  const name = path.basename(entry, '.ts');
  const outfile = path.join(outDir, `${name}.js`);
  esbuild.buildSync({
    entryPoints: [path.join(__dirname, '..', entry)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile,
    logLevel: 'silent',
  });
  console.log(`\n=== ${entry} ===`);
  execSync(`node "${outfile}"`, { stdio: 'inherit' });
  fs.rmSync(outfile, { force: true });
}

console.log('\nAll Auto unit test files passed.');
