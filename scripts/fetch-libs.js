/**
 * 无 root 环境下为 Chrome for Testing 补齐共享库：
 * 从 Debian bookworm 包索引解析准确 .deb 路径，下载后用 dpkg-deb -x 解包到本地，
 * 运行 Chrome 时通过 LD_LIBRARY_PATH 指向本地库目录。
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const zlib = require('zlib');
const { execSync } = require('child_process');

const ROOT = '/workspace/.chrome';
const DEBS = path.join(ROOT, 'debs');
const LIBS = path.join(ROOT, 'libs');
fs.mkdirSync(DEBS, { recursive: true });
fs.mkdirSync(LIBS, { recursive: true });

const WANT = [
  'libnspr4', 'libnss3', 'libatk1.0-0', 'libatk-bridge2.0-0', 'libcups2',
  'libdrm2', 'libxkbcommon0', 'libxcomposite1', 'libxdamage1', 'libxfixes3',
  'libxrandr2', 'libgbm1', 'libpango-1.0-0', 'libcairo2', 'libasound2',
  'libdbus-1-3', 'libatspi2.0-0', 'libexpat1', 'libx11-6', 'libxcb1',
  'libxext6', 'libglib2.0-0', 'libxi6', 'libavahi-client3',
  'libavahi-common3', 'libwayland-server0',
];

const get = (url) => new Promise((resolve, reject) => {
  https.get(url, (res) => {
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location)
      return resolve(get(res.headers.location));
    if (res.statusCode !== 200) return reject(new Error(`${url} -> ${res.statusCode}`));
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve(Buffer.concat(chunks)));
  }).on('error', reject);
});

(async () => {
  const idxUrl = 'https://deb.debian.org/debian/dists/bookworm/main/binary-arm64/Packages.gz';
  console.log('下载包索引…');
  const idx = zlib.gunzipSync(await get(idxUrl)).toString('utf8');
  const stanzas = idx.split('\n\n');
  const found = {};
  for (const st of stanzas) {
    const pkg = (st.match(/^Package: (.+)$/m) || [])[1];
    const arch = (st.match(/^Architecture: (.+)$/m) || [])[1];
    const fn = (st.match(/^Filename: (.+)$/m) || [])[1];
    if (pkg && WANT.includes(pkg) && arch === 'arm64' && !found[pkg]) found[pkg] = fn;
  }
  const missing = WANT.filter((w) => !found[w]);
  if (missing.length) throw new Error('索引中未找到：' + missing.join(', '));

  for (const [pkg, fn] of Object.entries(found)) {
    const deb = path.join(DEBS, path.basename(fn));
    if (!fs.existsSync(deb)) {
      console.log(`下载 ${pkg} -> ${path.basename(fn)}`);
      fs.writeFileSync(deb, await get(`https://deb.debian.org/debian/${fn}`));
    }
    // dpkg-deb 解包在无 root 下收尾的 utime 会报非致命错误，文件已落地，忽略退出码
    try { execSync(`dpkg-deb -x ${deb} ${LIBS}`, { stdio: 'ignore' }); }
    catch (e) { if (!fs.existsSync(path.join(LIBS, 'usr', 'lib', 'aarch64-linux-gnu'))) throw e; }
  }
  console.log('全部依赖已解包到', LIBS);
})().catch((e) => { console.error(e); process.exit(1); });
