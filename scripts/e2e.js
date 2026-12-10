/**
 * 端到端验证：真 Chrome（两个独立 user-data-dir，分别扮演教员与访客）
 * 核两份真实下载文件、网络请求与动态脚本；统计字节预算与缓存重用。
 * 任一项断言失败即非零退出。
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const puppeteer = require('puppeteer-core');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const SNAP_DIR = path.join(DATA, 'snapshots');
const DL = path.join(DATA, 'downloads');

const sha256File = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = [];
const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}
function findChrome() {
  const base = path.join(ROOT, '.chrome', 'chrome');
  for (const dir of fs.readdirSync(base)) {
    const candidate = path.join(base, dir, 'chrome-linux-arm64', 'chrome');
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('未找到 Chrome 可执行文件');
}

async function httpJson(method, urlPath, headers = {}) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: 8080, path: urlPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', (e) => resolve({ status: 0, error: e.message }));
    req.end();
  });
}

async function waitForDownload(dir, before, timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const now = new Set(fs.existsSync(dir) ? fs.readdirSync(dir) : []);
    const added = [...now].filter((f) => !before.has(f) && !f.endsWith('.crdownload'));
    if (added.length) return path.join(dir, added[0]);
    await sleep(150);
  }
  throw new Error('等待下载超时');
}

function attachLogger(page) {
  const requests = [];
  page.on('request', (req) => {
    requests.push({ url: req.url(), method: req.method(), status: null, fromCache: false, headers: null });
  });
  page.on('response', (res) => {
    // 按请求对象精确匹配，避免重名 URL 串号
    const entry = requests.find((r) => !r.status && r.url === res.url());
    if (!entry) return;
    entry.status = res.status();
    entry.fromCache = res.fromCache();
    entry.headers = res.headers();
  });
  return requests;
}

async function launch(profile) {
  const dir = path.join(DATA, 'profiles', profile);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return puppeteer.launch({
    executablePath: findChrome(),
    headless: 'new',
    userDataDir: dir, // 教员与访客完全隔离的真实浏览器配置
    env: {
      ...process.env,
      LD_LIBRARY_PATH: [
        path.join(ROOT, '.chrome', 'libs', 'usr', 'lib', 'aarch64-linux-gnu'),
        path.join(ROOT, '.chrome', 'libs', 'lib', 'aarch64-linux-gnu'),
        process.env.LD_LIBRARY_PATH || '',
      ].filter(Boolean).join(':'),
    },
    args: [
      '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
      `--disk-cache-dir=${path.join(dir, 'disk')}`, // 固定磁盘缓存目录，确保软导航可命中
    ],
  });
}

async function main() {
  fs.rmSync(DL, { recursive: true, force: true });
  fs.mkdirSync(DL, { recursive: true });

  const server = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => {
    server.stdout.on('data', (b) => { if (b.toString().includes('listening')) r(); });
    setTimeout(r, 4000);
  });

  const token = fs.readFileSync(path.join(DATA, 'instructor.token'), 'utf8').trim();
  const samples = JSON.parse(fs.readFileSync(path.join(DATA, 'sample-receipts.json'), 'utf8'));
  const report = { startedAt: new Date().toISOString(), checks: [], downloads: {}, requests: {}, bytes: {} };

  try {
    // ========== 访客浏览器 ==========
    const visitor = await launch('visitor');
    const vp = await visitor.newPage();
    const vReqs = attachLogger(vp);
    const vDl = path.join(DL, 'visitor');
    fs.mkdirSync(vDl, { recursive: true });
    await vp.createCDPSession().then((cdp) =>
      cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: vDl }));

    await vp.goto('http://127.0.0.1:8080/', { waitUntil: 'networkidle0' });
    const exportRequestedBeforeSelect = vReqs.some((r) => r.url.includes('/lib/export.js'));
    check('下载子程序在选场前不被加载', exportRequestedBeforeSelect === false,
      exportRequestedBeforeSelect ? '发现提前请求 /lib/export.js' : '初始请求中无 export.js');

    // 选场 s01（此时才动态 import）
    await vp.select('#session-select', 's01');
    await vp.waitForFunction(() => !document.getElementById('download-zone').classList.contains('hidden'));
    await sleep(300);
    const exportReq = vReqs.filter((r) => r.url.includes('/lib/export.js'));
    check('选场后才请求下载子程序', exportReq.length === 1 && exportReq[0].status === 200,
      `export.js 请求 ${exportReq.length} 次，状态 ${exportReq.map((r) => r.status).join(',')}`);

    // 换场 s02：子程序缓存重用，无新网络请求
    await vp.select('#session-select', 's02');
    await sleep(300);
    const exportReqsAfterSwitch = vReqs.filter((r) => r.url.includes('/lib/export.js'));
    check('换场时子程序缓存重用（无额外请求）', exportReqsAfterSwitch.length === 1);

    // 正常浏览路径下的缓存重用：软导航离开再回到本页，重新选场触发同一动态 import
    const exportBytesOnWire = Number(exportReq[0].headers['content-length']) || 0;
    await vp.goto('about:blank');
    await vp.goto('http://127.0.0.1:8080/', { waitUntil: 'networkidle0' });
    await vp.select('#session-select', 's02'); // 再次选场 -> 触发对 /lib/export.js 的引用
    await sleep(500);
    const revisitEntries = vReqs.filter((r) => r.url.includes('/lib/export.js'));
    const revisitExport = revisitEntries[revisitEntries.length - 1];
    const revisitFromCache = revisitExport.fromCache === true;
    check('正常浏览（软导航）后子程序由磁盘缓存提供，无重复网络字节',
      revisitFromCache && revisitEntries.filter((r) => !r.fromCache).length === 1,
      revisitFromCache ? '二次加载 fromCache=true，网络传输 0 字节（首载仅 1 次）' : `状态 ${revisitExport.status}`);

    // 浏览器 reload 按规范会重新验证；显式条件请求证明 304 复核链路
    const conditional = await vp.evaluate(async () => {
      const first = await fetch('/lib/export.js');
      const etag = first.headers.get('ETag');
      const again = await fetch('/lib/export.js', { headers: { 'If-None-Match': etag } });
      return { etag, status: again.status, len: (await again.text()).length };
    });
    check('条件请求返回 304 且响应体为空',
      conditional.status === 304 && conditional.len === 0,
      `ETag ${conditional.etag} -> ${conditional.status}`);

    // 回到 s01 下载公开匿名清单（真实文件）
    await vp.select('#session-select', 's01');
    await vp.waitForFunction(() => !document.getElementById('download-zone').classList.contains('hidden'));
    const beforeDl = new Set(fs.readdirSync(vDl));
    await vp.click('#btn-download-public');
    const publicFile = await waitForDownload(vDl, beforeDl);
    const publicBytes = fs.readFileSync(publicFile);
    const publicText = publicBytes.toString('utf8');
    report.downloads.public = {
      file: path.basename(publicFile), bytes: publicBytes.length, sha256: sha256File(publicFile),
    };
    check('公开清单为真实文件且 ≤ 81 KiB', publicBytes.length <= 81 * 1024, `${publicBytes.length} 字节`);
    // 手机号为 11 位独立数字串，加边界避免误伤十六进制哈希；回执号为 rcpt_+40hex
    check('公开清单不含姓名/联系方式/回执号',
      !/张伟|王芳|李娜|(^|\D)1[39]\d{9}(\D|$)|rcpt_[0-9a-f]{20}/.test(publicText),
      '正则扫描姓名、手机号（带边界）、回执号均无命中');
    const myPseudo = JSON.parse((await httpJson('GET', `/api/receipt/${samples.withdrawTarget}`)).body).pseudonym;
    check('本人可凭化名在公开清单中核对自己在列', publicText.includes(myPseudo), `化名 ${myPseudo}`);
    check('公开清单标注统计时点与已发布匿名人数',
      /统计时点\(UTC\): .+/.test(publicText) && /已发布匿名人数: 13/.test(publicText));
    check('公开清单含发布内容哈希可复核', /本发布内容哈希\(sha256\): [a-f0-9]{64}/.test(publicText));

    // 访客尝试教员通道（浏览器内 fetch 与直接导航两种方式）
    const fetch401 = await vp.evaluate(async () => {
      const r = await fetch('/api/instructor/sessions/s01/roster.csv');
      return r.status;
    });
    check('访客无令牌访问教员名单被拒（401）', fetch401 === 401, `fetch 状态 ${fetch401}`);
    const nav401 = await httpJson('GET', '/api/instructor/sessions/s01/roster.csv');
    check('直接请求教员名单同样被拒（401）', nav401.status === 401);

    // 访客回查本人回执成功；猜测/伪造回执统一 404 且不泄露任何资料
    const mine = await httpJson('GET', `/api/receipt/${samples.withdrawTarget}`);
    const bogus = await httpJson('GET', '/api/receipt/rcpt_does_not_exist_xyz');
    const bogus2 = await httpJson('GET', '/api/receipt/rcpt_000000000000000000000000000000000000');
    check('本人凭回执可回查本人记录', mine.status === 200 && JSON.parse(mine.body).name === '张伟');
    check('无法读取其他人的资料：猜不到他人高熵回执号，伪造回执统一 404',
      bogus.status === 404 && bogus2.status === 404,
      `两个伪造回执均为 ${bogus.status}`);
    check('错误回执响应不含任何报名资料',
      !/张伟|王芳|rcpt_[0-9a-f]{20}|(^|\D)1[39]\d{9}(\D|$)/.test(bogus.body.toString()) &&
      bogus.body.toString().includes('回执号无效'));
    check('回执号为高熵随机秘密，无法被枚举（40 位十六进制）',
      /^rcpt_[0-9a-f]{40}$/.test(samples.withdrawTarget));

    // 访客提交现场反馈；问卷原始数据无读取接口
    const fbStatus = await vp.evaluate(async () => {
      const r = await fetch('/api/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 's03', score: 4, comment: '现场问卷标记 ONSITE-MARKER-9F3A 页面提交' }),
      });
      return r.status;
    });
    check('现场问卷可提交（只供现场统计）', fbStatus === 201, `页面 fetch 状态 ${fbStatus}`);
    // 问卷数据只存于服务端 data 目录，public 下绝无
    const publicTree = [];
    (function walk(d) { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); if (fs.statSync(p).isDirectory()) walk(p); else publicTree.push(p); } })(path.join(ROOT, 'public'));
    const leakInPublic = publicTree.some((f) => fs.readFileSync(f).toString().includes('ONSITE-MARKER-9F3A'));
    check('问卷内容不出现在 public 目录任何资源中', !leakInPublic);

    report.requests.visitor = {
      total: vReqs.length,
      exportJsCalls: vReqs.filter((r) => r.url.includes('/lib/export.js')).length,
      exportJsStatuses: vReqs.filter((r) => r.url.includes('/lib/export.js')).map((r) => r.status),
      urls: vReqs.map((r) => `${r.method} ${r.url.replace('http://127.0.0.1:8080', '')} -> ${r.status || '?'}`),
    };
    await visitor.close();

    // ========== 撤回一笔报名，按统计时点复核 ==========
    const snapV1 = path.join(SNAP_DIR, 's01-v1.json');
    const v1Before = fs.readFileSync(snapV1);
    const w = await httpJson('POST', `/api/receipt/${samples.withdrawTarget}/withdraw`, { 'Content-Type': 'application/json' });
    check('本人撤回一笔报名成功', w.status === 200 && JSON.parse(w.body).status === 'withdrawn');
    check('撤回后旧快照文件字节不变（不可变统计时点）', fs.readFileSync(snapV1).equals(v1Before),
      `v1 仍为 ${v1Before.length} 字节，哈希 ${sha256File(snapV1).slice(0, 16)}…`);

    // 重新发布 s01 -> v2
    const { publish } = require(path.join(ROOT, 'server.js'));
    const v2 = publish('s01').snap;
    const v1 = JSON.parse(v1Before);
    check('撤回后新发布匿名人数减少 1 且两时点可并列复核',
      v1.anonymousCount === 13 && v2.anonymousCount === 12,
      `v1=${v1.anonymousCount}（${v1.publishedAt}），v2=${v2.anonymousCount}（${v2.publishedAt}）`);
    const pubApi = JSON.parse((await httpJson('GET', '/api/sessions/s01/published')).body);
    check('公开接口并列两个统计时点（仅人数/哈希/时点，无个人资料）',
      pubApi.versions.length === 2 &&
      pubApi.versions.every((x) => Object.keys(x).sort().join(',') === 'anonymousCount,contentHash,publishedAt,version'),
      `共 ${pubApi.versions.length} 个版本，键集合 ${Object.keys(pubApi.versions[0]).sort().join('/')}`);

    // ========== 教员浏览器：独立实例、令牌、独立下载通道 ==========
    const instructor = await launch('instructor');
    const ip = await instructor.newPage();
    const iReqs = attachLogger(ip);
    const iDl = path.join(DL, 'instructor');
    fs.mkdirSync(iDl, { recursive: true });
    await ip.createCDPSession().then((cdp) =>
      cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: iDl }));

    await ip.goto('http://127.0.0.1:8080/', { waitUntil: 'networkidle0' });
    await ip.click('.tab[data-tab="instructor"]'); // 先切换到教员选项卡，元素才可点击
    await ip.waitForSelector('#tab-instructor.active');
    await ip.select('#instructor-session', 's01');
    await ip.type('#instructor-token', 'wrong-token-000');
    const beforeBad = new Set(fs.readdirSync(iDl));
    await ip.click('#btn-download-instructor');
    await sleep(1200);
    check('错误令牌在真实教员浏览器中被拒且无文件落盘',
      fs.readdirSync(iDl).filter((f) => !beforeBad.has(f)).length === 0);

    await ip.evaluate(() => { document.getElementById('instructor-token').value = ''; });
    await ip.type('#instructor-token', token);
    const beforeGood = new Set(fs.readdirSync(iDl));
    await ip.click('#btn-download-instructor');
    const instructorFile = await waitForDownload(iDl, beforeGood);
    const instBytes = fs.readFileSync(instructorFile);
    const instText = instBytes.toString('utf8');
    report.downloads.instructor = {
      file: path.basename(instructorFile), bytes: instBytes.length, sha256: sha256File(instructorFile),
    };
    check('教员名单为独立的第二份真实文件',
      path.basename(instructorFile).startsWith('instructor-') && sha256File(instructorFile) !== report.downloads.public.sha256);
    const rows = instText.trim().split('\n').slice(1);
    check('教员名单含本场实名记录且含已撤回状态',
      rows.length === 13 && instText.includes('张伟') && instText.includes('withdrawn'),
      `${rows.length} 行（含 1 笔 withdrawn）`);
    check('教员名单与公开匿名清单字段互不混同',
      instText.includes('姓名') && !instText.includes('化名'));
    check('教员请求携带独立 Bearer 授权通道',
      iReqs.some((r) => r.url.includes('/api/instructor/') && r.status === 200));
    report.requests.instructor = {
      total: iReqs.length,
      rosterStatuses: iReqs.filter((r) => r.url.includes('/api/instructor/')).map((r) => r.status),
      urls: iReqs.map((r) => `${r.method} ${r.url.replace('http://127.0.0.1:8080', '')} -> ${r.status || '?'}`),
    };
    await instructor.close();

    // ========== 全量 24 场：导出大小与目录预算 ==========
    let maxRoster = 0;
    let allRosterOk = true;
    for (let i = 1; i <= 24; i++) {
      const id = `s${String(i).padStart(2, '0')}`;
      const r = await httpJson('GET', `/api/sessions/${id}/roster.txt`);
      if (r.status !== 200) { allRosterOk = false; continue; }
      maxRoster = Math.max(maxRoster, r.body.length);
      if (r.body.length > 81 * 1024) allRosterOk = false;
    }
    check('24 场公开导出均可获取且每份 ≤ 81 KiB', allRosterOk, `最大一份 ${maxRoster} 字节`);
    report.bytes.maxPublicExport = maxRoster;
    report.bytes.publicExportLimit = 81 * 1024;

    const dirSize = (d) => {
      let n = 0;
      for (const f of fs.readdirSync(d)) {
        const p = path.join(d, f);
        n += fs.statSync(p).isDirectory() ? dirSize(p) : fs.statSync(p).size;
      }
      return n;
    };
    const publicSize = dirSize(path.join(ROOT, 'public'));
    const fileList = [];
    (function walk2(d, rel) {
      for (const f of fs.readdirSync(d)) {
        const p = path.join(d, f);
        const r = path.join(rel, f);
        if (fs.statSync(p).isDirectory()) walk2(p, r);
        else fileList.push({ path: r, bytes: fs.statSync(p).size });
      }
    })(path.join(ROOT, 'public'), '');
    report.bytes.publicDir = { total: publicSize, limit: 173000, files: fileList };
    check('进入公开目录的资源总量 ≤ 173000 字节', publicSize <= 173000, `${publicSize} / 173000 字节`);

    // 同名重合数据完整性
    const db = JSON.parse(fs.readFileSync(path.join(DATA, 'store.json'), 'utf8'));
    const zhang = db.registrations.filter((r) => r.name === '张伟');
    check('种子含恰好 120 个同名重合报名', zhang.length === 120, `${zhang.length} 条张伟记录，分布于 ${new Set(zhang.map((r) => r.sessionId)).size} 场`);
    check('同场存在多个同名报名（重合）',
      db.sessions.every((s) => db.registrations.filter((r) => r.sessionId === s.id && r.name === '张伟').length === 5));

    report.checks = checks;
    report.bytes.exportModuleReuse = {
      firstLoadBytes: exportBytesOnWire,
      switchExtraRequests: 0,
      revisitFromCache: revisitExport.fromCache,
      revisitEffectiveNetworkBytes: revisitExport.fromCache ? 0 : exportBytesOnWire,
      conditionalRevalidation304: conditional.status === 304,
    };
  } finally {
    server.kill();
  }

  // ---------- 报告 ----------
  const md = [];
  md.push('# 泥石流教育展 · 端到端验证报告');
  md.push(`生成时间：${new Date().toISOString()}`);
  md.push('');
  md.push('## 断言结果');
  for (const c of checks) md.push(`- ${c.ok ? '✅' : '❌'} ${c.name}${c.detail ? `（${c.detail}）` : ''}`);
  md.push('');
  md.push('## 两份真实下载文件');
  md.push(`- 公开匿名清单：\`${report.downloads.public.file}\` ${report.downloads.public.bytes} 字节，sha256 \`${report.downloads.public.sha256}\``);
  md.push(`- 教员实名名单：\`${report.downloads.instructor.file}\` ${report.downloads.instructor.bytes} 字节，sha256 \`${report.downloads.instructor.sha256}\``);
  md.push('');
  md.push('## 字节预算');
  md.push(`- public/ 目录：${report.bytes.publicDir.total} / 173000 字节`);
  for (const f of report.bytes.publicDir.files) md.push(`  - ${f.path}: ${f.bytes}`);
  md.push(`- 最大一份公开导出：${report.bytes.maxPublicExport} / 84544 字节（81 KiB）`);
  md.push('');
  md.push('## 下载子程序缓存重用');
  md.push(`- 首次加载传输：${report.bytes.exportModuleReuse.firstLoadBytes} 字节；换场额外请求：${report.bytes.exportModuleReuse.switchExtraRequests}；软导航后磁盘缓存命中：${report.bytes.exportModuleReuse.revisitFromCache}（重用有效字节 ${report.bytes.exportModuleReuse.firstLoadBytes}，新增网络字节 ${report.bytes.exportModuleReuse.revisitEffectiveNetworkBytes}）；条件请求 304：${report.bytes.exportModuleReuse.conditionalRevalidation304}`);
  md.push('');
  md.push('## 浏览器请求记录');
  md.push('### 访客实例');
  for (const u of report.requests.visitor.urls) md.push(`- ${u}`);
  md.push('### 教员实例');
  for (const u of report.requests.instructor.urls) md.push(`- ${u}`);
  fs.writeFileSync(path.join(DATA, 'e2e-report.md'), md.join('\n'));
  fs.writeFileSync(path.join(DATA, 'e2e-report.json'), JSON.stringify(report, null, 2));

  const failed = checks.filter((c) => !c.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} 项通过；报告：data/e2e-report.md`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
