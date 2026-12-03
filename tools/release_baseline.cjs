/**
 * 构建两个 Windows 包，逐包核验校验和、可执行入口和体积。
 * 版本变更或有意调整体积后运行 node tools/release_baseline.cjs --update。
 */
const { spawnSync } = require('node:child_process');
const { readFileSync, statSync, writeFileSync } = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const BASELINE = path.join(ROOT, 'docs', 'release-baseline.json');
const PACKAGES = ['video-acquire-ts', 'vdacc-mcp'];
const VERSION = require('../package.json').version;

function fail(message) {
  console.error('[baseline]', message);
  process.exit(1);
}

function python(...args) {
  const run = spawnSync('python', ['-B', ...args], { cwd: ROOT, stdio: 'inherit' });
  if (run.error) fail(run.error.message);
  if (run.status !== 0) fail(args[0] + ' 失败，退出码 ' + run.status);
}

function measure(name) {
  const dir = path.join(ROOT, 'dist', name);
  const manifest = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  if (manifest.name !== name || manifest.version !== VERSION) fail(name + ' 包名或版本不一致');
  return {
    totalBytes: manifest.total_bytes,
    zipBytes: statSync(dir + '.zip').size,
    files: Object.fromEntries(manifest.files.map(item => [item.path, item.bytes])),
  };
}

function compare(name, current, previous) {
  if (!previous) fail(name + ' 缺少基线');
  // ZIP 与未压缩总量都反映分发成本。单文件的波动只提示，便于定位增量。
  for (const field of ['totalBytes', 'zipBytes']) {
    const before = previous[field];
    if (!(before > 0)) fail(name + ' 基线缺少有效的 ' + field);
    const drift = (current[field] - before) / before;
    const message = name + ' ' + field + ' ' + before + ' → ' + current[field]
      + ' (' + (drift * 100).toFixed(1) + '%)';
    if (Math.abs(drift) >= 0.25) fail(message + '，达到 25% 阈值');
    console.log(Math.abs(drift) >= 0.10 ? '[注意]' : '[baseline]', message);
  }
  for (const file of Object.keys(previous.files)) {
    if (!(file in current.files)) fail(name + ' 缺少文件 ' + file);
  }
  for (const [file, bytes] of Object.entries(current.files)) {
    const before = previous.files[file];
    if (!before || Math.abs(bytes - before) / before >= 0.20) {
      console.log('[注意]', name, file, before || '新增', '→', bytes);
    }
  }
}

function main() {
  if (process.argv.slice(2).some(arg => arg !== '--update')) fail('可选参数为 --update');
  python('tools/build_skill_ts.py', '--target', 'all', '--zip');
  python('tools/verify_skill_ts.py', '--smoke', ...PACKAGES.map(name => 'dist/' + name + '.zip'));

  const packages = Object.fromEntries(PACKAGES.map(name => [name, measure(name)]));
  if (process.argv.includes('--update')) {
    writeFileSync(BASELINE, JSON.stringify({ version: VERSION, packages }, null, 2) + '\n', 'utf8');
    console.log('[baseline] 已写入', path.relative(ROOT, BASELINE));
    return;
  }
  const baseline = JSON.parse(readFileSync(BASELINE, 'utf8'));
  if (baseline.version !== VERSION) fail('基线版本不同，请复核后运行 --update');
  for (const name of PACKAGES) compare(name, packages[name], baseline.packages?.[name]);
}

main();
