import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginsDir = path.join(os.homedir(), '.dida', 'plugins');
const stateFile = path.join(pluginsDir, 'plugins.json');
const devStateFile = path.join(pluginsDir, 'dev-plugins.json');
const manifest = JSON.parse(fs.readFileSync(path.join(here, 'package.json'), 'utf8'));

let state = { installed: [], history: [], settings: {}, marketCache: [], marketCachedAt: 0 };
try {
  if (fs.existsSync(stateFile)) state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
} catch {
  throw new Error('plugins.json 无法解析，请先修复 dida 插件清单');
}

let devState = { plugins: [] };
try {
  if (fs.existsSync(devStateFile)) devState = JSON.parse(fs.readFileSync(devStateFile, 'utf8'));
} catch {
  throw new Error('dev-plugins.json 无法解析，请先修复开发插件目录清单');
}
if (!Array.isArray(devState.plugins) || devState.plugins.some((item) => typeof item !== 'string')) {
  throw new Error('dev-plugins.json 格式无效');
}

const installed = Array.isArray(state.installed) ? state.installed : [];
const previous = installed.find((item) => item?.name === manifest.name);
const isDev = Boolean(manifest.development || manifest.devServer);
const staticEntryUrl = manifest.entryUrl
  ? (/^https?:\/\//i.test(manifest.entryUrl)
      ? manifest.entryUrl
      : pathToFileURL(path.resolve(here, manifest.entryUrl)).href)
  : pathToFileURL(path.join(here, 'index.html')).href;
const entry = {
  ...manifest,
  rootPath: here,
  entryUrl: manifest.development ?? staticEntryUrl,
  source: 'local',
  installedAt: previous?.installedAt ?? Date.now(),
  apiProfile: 'bridge',
  isDev,
  hasDevBackend: Boolean(manifest.developmentBackend),
  enabled: previous?.enabled ?? true,
  grantedPermissions: previous?.grantedPermissions ?? manifest.permissions ?? [],
};

const nextInstalled = installed.filter((item) => item?.name !== manifest.name);
nextInstalled.push(entry);
const key = (value) => process.platform === 'win32' ? value.toLowerCase() : value;
const devPaths = isDev
  ? [...devState.plugins.filter((item) => key(path.resolve(item)) !== key(path.resolve(here))), here]
  : devState.plugins.filter((item) => key(path.resolve(item)) !== key(path.resolve(here)));

fs.mkdirSync(pluginsDir, { recursive: true });
fs.writeFileSync(stateFile, JSON.stringify({ ...state, installed: nextInstalled }, null, 2), 'utf8');
fs.writeFileSync(devStateFile, JSON.stringify({ plugins: devPaths }, null, 2), 'utf8');
console.log('已登记开发插件：', entry.name, '→', entry.rootPath);
