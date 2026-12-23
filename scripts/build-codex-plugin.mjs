#!/usr/bin/env node
/**
 * Build the installable Codex desktop plugin + local marketplace from this
 * repository. The generated directory is self-contained (including node_modules)
 * and can be added with:
 *
 *   codex plugin marketplace add <repo>/dist/ai-hub-codex-marketplace
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DIST = path.join(ROOT, 'dist');
const MARKETPLACE = path.join(DIST, 'ai-hub-codex-marketplace');
const PLUGIN_NAME = 'dsh-mobile-codex';
const MARKETPLACE_NAME = 'ai-hub-codex';
const OUT = path.join(MARKETPLACE, 'plugins', PLUGIN_NAME);
const TEMPLATE = path.join(ROOT, 'codex-plugin');

const RUNTIME_DEPENDENCIES = {
  '@deepseek-ai/schemastery': '3.18.4',
  'bonjour-service': '1.4.4',
  qrcode: '1.5.4',
  ws: '8.23.2',
};

function copyTree(from, to) {
  fs.cpSync(from, to, { recursive: true, dereference: true });
}

function copyInto(name) {
  const from = path.join(ROOT, name);
  if (!fs.existsSync(from)) return;
  copyTree(from, path.join(OUT, name));
}

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

// 1. Codex plugin metadata, skill, hook and stdio MCP server.
copyTree(TEMPLATE, OUT);
const iconSource = path.join(ROOT, 'icon.png');
if (fs.existsSync(iconSource)) {
  fs.mkdirSync(path.join(OUT, 'assets'), { recursive: true });
  fs.copyFileSync(iconSource, path.join(OUT, 'assets', 'icon.png'));
}

// 2. The existing DSH mobile plugin implementation, reused without forking the
//    protocol routes. The Codex-only host module lives under lib/codex-host.
for (const dir of ['lib', 'config', 'extension-registry', 'extensions', 'locale', 'dsh-mobile-credentials']) {
  copyInto(dir);
}
const codexDocs = path.join(ROOT, 'docs', 'codex-desktop-plugin.md');
if (fs.existsSync(codexDocs)) {
  fs.mkdirSync(path.join(OUT, 'docs'), { recursive: true });
  fs.copyFileSync(codexDocs, path.join(OUT, 'docs', 'codex-desktop-plugin.md'));
}

// 3. Runtime manifest for Node resolution (type=module matches the repo root;
//    the CommonJS subdirectories carry their own package.json as in the repo).
const pluginManifest = JSON.parse(fs.readFileSync(path.join(TEMPLATE, '.codex-plugin', 'plugin.json'), 'utf8'));
const manifest = {
  name: PLUGIN_NAME,
  version: pluginManifest.version,
  private: true,
  type: 'module',
  description: 'AI-HUB mobile bridge host for Codex desktop (reuses dsh-mobile-plugin).',
  dependencies: RUNTIME_DEPENDENCIES,
};
fs.writeFileSync(path.join(OUT, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);

// 4. The marketplace root is the directory that `codex plugin marketplace add`
//    receives. source.path is relative to that root.
const marketplace = {
  name: MARKETPLACE_NAME,
  interface: { displayName: 'AI-HUB Codex Plugins' },
  plugins: [
    {
      name: PLUGIN_NAME,
      source: { source: 'local', path: `./plugins/${PLUGIN_NAME}` },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      category: 'Productivity',
    },
  ],
};
const marketFile = path.join(MARKETPLACE, '.agents', 'plugins', 'marketplace.json');
fs.mkdirSync(path.dirname(marketFile), { recursive: true });
fs.writeFileSync(marketFile, `${JSON.stringify(marketplace, null, 2)}\n`);

// 5. Install only the bridge's runtime dependencies. Codex plugins do not run
//    npm install for the user, so the plugin folder must be self-contained.
const nodeModules = path.join(OUT, 'node_modules');
if (!fs.existsSync(nodeModules) || process.argv.includes('--force-install')) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const cache = process.env.npm_config_cache || path.join(ROOT, '.npm-cache');
  const result = spawnSync(npm, [
    'install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--legacy-peer-deps',
  ], {
    cwd: OUT,
    env: { ...process.env, npm_config_cache: cache },
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.status !== 0) {
    console.error('codex plugin runtime dependency install failed');
    process.exit(result.status || 1);
  }
}

// 6. A small copy-paste note next to the marketplace for manual installs.
fs.writeFileSync(path.join(MARKETPLACE, 'INSTALL.md'), [
  '# AI-HUB for Codex — local marketplace',
  '',
  '## Install through the Codex / ChatGPT desktop Plugins directory',
  '',
  'Run once from this folder (or pass its absolute path):',
  '',
  '```powershell',
  'codex plugin marketplace add .',
  '```',
  '',
  'Then open the Codex desktop app → 插件 (Plugins) → choose **AI-HUB Codex Plugins**',
  '→ install **AI-HUB for Codex**. Restart the app if the new marketplace is not listed immediately.',
  '',
  'You can also run `codex plugin add dsh-mobile-codex@ai-hub-codex` after adding the marketplace.',
  '',
  '## Pair the phone',
  '',
  'After installing/enabling the plugin, either:',
  '',
  '- ask Codex in a new chat: “把手机连上 Codex，显示配对二维码”; or',
  '- open `http://127.0.0.1:51890/codex-mobile` on this computer (the plugin starts the bridge when a session starts).',
  '',
  'Scan the QR code on that page with the AI-HUB phone app. The page is loopback-only;',
  'the bridge listens on the LAN port 51890 by default. Set `CODEX_MOBILE_PORT` to change it.',
  '',
  'Beta limits: relay/offline push, approvals, images and DSH-only tools are not bridged yet.',
  '',
].join('\n'));

console.log(`Built ${path.relative(ROOT, OUT)}`);
console.log(`Marketplace root: ${MARKETPLACE}`);
