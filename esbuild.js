const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');

const watch = process.argv.includes('--watch');
const production = process.argv.includes('--production');

/** @type {import('esbuild').BuildOptions} */
const extensionBuild = {
  entryPoints: [path.join(__dirname, 'src/extension.ts')],
  bundle: true,
  outfile: path.join(__dirname, 'dist/extension.js'),
  // Bundle SDK deps into the extension so the VSIX is self-contained.
  // vscode is the only runtime module provided by the host.
  external: ['vscode'],
  format: 'cjs',
  platform: 'node',
  // Match current Node LTS floor used by recent VS Code / Cursor Electron hosts.
  target: 'node22',
  sourcemap: production ? false : true,
  sourcesContent: false,
  minify: production,
  logLevel: 'info',
  mainFields: ['module', 'main'],
  conditions: ['import', 'require', 'default'],
};

/** @type {import('esbuild').BuildOptions} */
const webviewBuild = {
  entryPoints: [path.join(__dirname, 'src/webview/main.ts')],
  bundle: true,
  outfile: path.join(__dirname, 'dist/webview.js'),
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  sourcemap: production ? false : true,
  sourcesContent: false,
  minify: production,
  logLevel: 'info',
};

async function run() {
  if (watch) {
    const extCtx = await esbuild.context(extensionBuild);
    const webCtx = await esbuild.context(webviewBuild);
    await Promise.all([extCtx.watch(), webCtx.watch()]);
    console.log('[watch] rebuilding on changes…');
  } else {
    await Promise.all([esbuild.build(extensionBuild), esbuild.build(webviewBuild)]);
    if (production) {
      for (const map of ['dist/extension.js.map', 'dist/webview.js.map']) {
        fs.rmSync(path.join(__dirname, map), { force: true });
      }
    }
    console.log('[build] done');
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
