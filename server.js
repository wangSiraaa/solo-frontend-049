/**
 * 泥石流教育展 —— 演练报名与公开清单服务（零外部依赖）
 *
 * 访问分层：
 *   公开  GET  /api/sessions, /api/sessions/:id/published（统计时点与人数，无个人资料）
 *         GET  /api/sessions/:id/roster.txt            公开匿名清单（哈希化名，无姓名/联系方式）
 *   个人  GET  /api/receipt/:receiptId                  凭参加回执回查本人记录（回执号为高熵秘密）
 *         POST /api/receipt/:receiptId/withdraw         仅本人撤回自己的报名
 *   教员  GET  /api/instructor/sessions/:id/roster.csv  Bearer 令牌，实名名单，独立入口
 *
 * 反馈问卷：POST /api/feedback 只做现场统计，原始问卷不提供任何读取/导出接口。
 *
 * 发布快照不可变：每次发布把当时人数哈希固化到 data/snapshots/ 下的文件，
 * 撤回后重新发布只会新增文件，旧文件字节不变，可按统计时点复核。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname);
const PUBLIC = path.join(ROOT, 'public');
const DATA = path.join(ROOT, 'data');
const STORE = path.join(DATA, 'store.json');
const SNAP_DIR = path.join(DATA, 'snapshots');
const TOKEN_FILE = path.join(DATA, 'instructor.token');
const PORT = Number(process.env.PORT || 8080);

fs.mkdirSync(SNAP_DIR, { recursive: true });

const load = () => JSON.parse(fs.readFileSync(STORE, 'utf8'));
const save = (db) => {
  const tmp = STORE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, STORE);
};
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const pseudonym = (receiptId) => sha256(`roster:${receiptId}`).slice(0, 12); // 不可逆化名

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function sendJson(res, code, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 16 * 1024) reject(new Error('body too large'));
      else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}

function isInstructor(req) {
  const h = req.headers.authorization || '';
  const expected = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
  const m = h.match(/^Bearer (.+)$/);
  // 恒时比较，避免令牌侧信道
  return !!m && m[1].length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(m[1]), Buffer.from(expected));
}

/** 带 ETag / 缓存语义的文件式响应（公开导出与静态资源共用） */
function cachedFileResponse(req, res, filePath, contentType, bytes, maxAge) {
  const etag = `"${sha256(bytes).slice(0, 27)}"`;
  if ((req.headers['if-none-match'] || '') === etag) {
    // 304 无响应体，不携带 Content-Length，避免与实体长度混淆
    res.writeHead(304, {
      'Content-Type': contentType,
      'ETag': etag,
      'Cache-Control': `public, max-age=${maxAge}`,
    });
    return res.end();
  }
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': bytes.length,
    'ETag': etag,
    'Cache-Control': `public, max-age=${maxAge}`,
  });
  res.end(bytes);
}

/** 只允许服务 public/ 内文件，防路径穿越 */
function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.normalize(path.join(PUBLIC, decodeURIComponent(rel)));
  if (!filePath.startsWith(PUBLIC + path.sep) && filePath !== PUBLIC) {
    return sendJson(res, 403, { error: 'forbidden' });
  }
  fs.readFile(filePath, (err, bytes) => {
    if (err) return sendJson(res, 404, { error: 'not found' });
    const ext = path.extname(filePath).toLowerCase();
    cachedFileResponse(req, res, filePath, MIME[ext] || 'application/octet-stream', bytes, 3600);
  });
}

// ---------------- 公开匿名清单 ----------------
function buildRosterText(session, snapshot, regs) {
  const lines = [];
  lines.push('# 泥石流避险演练 · 公开匿名清单（核对用）');
  lines.push(`# 场次: ${session.id} | ${session.title}`);
  lines.push(`# 时间: ${session.date} ${session.time}  地点: ${session.location}`);
  lines.push(`# 发布序号: v${snapshot.version}  统计时点(UTC): ${snapshot.publishedAt}`);
  lines.push(`# 已发布匿名人数: ${snapshot.anonymousCount}`);
  lines.push('# 说明: 化名 = sha256 前12位；本文件不含姓名、联系方式或回执号。');
  lines.push('# 可在“回执回查”页输入本人回执号，在本清单中核对自己是否在列。');
  lines.push('序号,化名');
  regs.forEach((r, i) => lines.push(`${i + 1},${pseudonym(r.receiptId)}`));
  lines.push(`# 本发布内容哈希(sha256): ${snapshot.contentHash}`);
  return lines.join('\n') + '\n';
}

function snapshotFile(sessionId, version) {
  return path.join(SNAP_DIR, `${sessionId}-v${version}.json`);
}

const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, `http://${req.headers.host}`).pathname;
  try {
    // ---------- 公开 API ----------
    let m = pathname.match(/^\/api\/sessions\/([a-z0-9]+)\/published$/);
    if (req.method === 'GET' && m) {
      const db = load();
      const s = db.sessions.find((x) => x.id === m[1]);
      if (!s) return sendJson(res, 404, { error: 'session not found' });
      const files = fs.readdirSync(SNAP_DIR).filter((f) => f.startsWith(`${m[1]}-v`));
      const versions = files.map((f) => JSON.parse(fs.readFileSync(path.join(SNAP_DIR, f), 'utf8')))
        .sort((a, b) => a.version - b.version)
        .map((v) => ({ version: v.version, publishedAt: v.publishedAt, anonymousCount: v.anonymousCount, contentHash: v.contentHash }));
      // 只返回人数与时点，不含任何个人资料
      return sendJson(res, 200, { sessionId: s.id, title: s.title, date: s.date, time: s.time, versions });
    }

    m = pathname.match(/^\/api\/sessions\/([a-z0-9]+)\/roster\.txt$/);
    if (req.method === 'GET' && m) {
      const db = load();
      const s = db.sessions.find((x) => x.id === m[1]);
      if (!s) return sendJson(res, 404, { error: 'session not found' });
      const files = fs.readdirSync(SNAP_DIR).filter((f) => f.startsWith(`${m[1]}-v`));
      if (!files.length) return sendJson(res, 409, { error: '该场次尚未发布公开清单' });
      const snap = files.map((f) => JSON.parse(fs.readFileSync(path.join(SNAP_DIR, f), 'utf8')))
        .sort((a, b) => b.version - a.version)[0];
      const regs = snap.entries
        .map((rid) => db.registrations.find((r) => r.receiptId === rid))
        .filter(Boolean);
      const text = buildRosterText(s, snap, regs);
      return cachedFileResponse(req, res, null, 'text/plain; charset=utf-8', Buffer.from(text, 'utf8'), 3600);
    }

    if (req.method === 'GET' && pathname === '/api/sessions') {
      const db = load();
      return sendJson(res, 200, {
        sessions: db.sessions.map((s) => ({
          id: s.id, title: s.title, date: s.date, time: s.time, location: s.location,
          capacity: s.capacity, open: s.open,
        })),
      });
    }

    // ---------- 个人：回执回查（仅本人） ----------
    m = pathname.match(/^\/api\/receipt\/([A-Za-z0-9_]+)$/);
    if (req.method === 'GET' && m) {
      const db = load();
      const r = db.registrations.find((x) => x.receiptId === m[1]);
      if (!r) return sendJson(res, 404, { error: '回执号无效' }); // 不区分“不存在/他人”，避免枚举
      const s = db.sessions.find((x) => x.id === r.sessionId);
      return sendJson(res, 200, {
        receiptId: r.receiptId, sessionId: r.sessionId, sessionTitle: s.title,
        date: s.date, time: s.time, location: s.location,
        name: r.name, status: r.status, createdAt: r.createdAt,
        pseudonym: pseudonym(r.receiptId),
      });
    }

    m = pathname.match(/^\/api\/receipt\/([A-Za-z0-9_]+)\/withdraw$/);
    if (req.method === 'POST' && m) {
      const db = load();
      const r = db.registrations.find((x) => x.receiptId === m[1]);
      if (!r) return sendJson(res, 404, { error: '回执号无效' });
      if (r.status === 'withdrawn') return sendJson(res, 409, { error: '该报名已撤回' });
      r.status = 'withdrawn';
      r.withdrawnAt = new Date().toISOString();
      save(db);
      return sendJson(res, 200, { ok: true, receiptId: r.receiptId, status: r.status });
    }

    // ---------- 反馈问卷：只写不读，永不导出 ----------
    if (req.method === 'POST' && pathname === '/api/feedback') {
      const body = await readBody(req);
      if (!body.sessionId || typeof body.score !== 'number') return sendJson(res, 400, { error: 'bad feedback' });
      const db = load();
      if (!db.sessions.some((s) => s.id === body.sessionId)) return sendJson(res, 404, { error: 'session not found' });
      db.feedback.push({
        id: crypto.randomBytes(6).toString('hex'),
        sessionId: body.sessionId,
        score: Math.min(5, Math.max(1, body.score)),
        comment: String(body.comment || '').slice(0, 200),
        createdAt: new Date().toISOString(),
      });
      save(db);
      return sendJson(res, 201, { ok: true, note: '问卷仅用于现场统计，不进入任何导出文件' });
    }

    // ---------- 教员：实名名单（独立入口，Bearer 令牌） ----------
    m = pathname.match(/^\/api\/instructor\/sessions\/([a-z0-9]+)\/roster\.csv$/);
    if (m) {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
      if (!isInstructor(req)) {
        res.writeHead(401, { 'WWW-Authenticate': 'Bearer', 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ error: '需要教员令牌' }));
      }
      const db = load();
      const s = db.sessions.find((x) => x.id === m[1]);
      if (!s) return sendJson(res, 404, { error: 'session not found' });
      const rows = db.registrations.filter((r) => r.sessionId === s.id);
      const csv = [
        '﻿序号,回执号,姓名,状态,报名时间(UTC),场次',
        ...rows.map((r, i) => [i + 1, r.receiptId, r.name, r.status, r.createdAt, s.id].join(',')),
      ].join('\n') + '\n';
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="instructor-${s.id}-roster.csv"`,
        'Cache-Control': 'no-store',
      });
      return res.end(Buffer.from(csv, 'utf8'));
    }

    // ---------- 静态资源（仅 public/） ----------
    if (req.method === 'GET') return serveStatic(req, res, pathname);
    sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    sendJson(res, 500, { error: e.message });
  }
});

/**
 * 发布公开清单：生成不可变快照文件。
 * 撤回后再次发布 -> 新 version、新文件；旧文件保持原样。
 */
function publish(sessionId) {
  const db = load();
  const s = db.sessions.find((x) => x.id === sessionId);
  if (!s) throw new Error('session not found');
  const existing = fs.readdirSync(SNAP_DIR).filter((f) => f.startsWith(`${sessionId}-v`)).length;
  const version = existing + 1;
  const entries = db.registrations
    .filter((r) => r.sessionId === sessionId && r.status === 'registered')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((r) => r.receiptId);
  const publishedAt = new Date().toISOString();
  const contentHash = sha256(entries.map((rid) => pseudonym(rid)).join('|') + '|' + publishedAt);
  const snap = { sessionId, version, publishedAt, anonymousCount: entries.length, contentHash, entries };
  const file = snapshotFile(sessionId, version);
  fs.writeFileSync(file, JSON.stringify(snap, null, 2)); // 只写一次，之后不修改
  return { file, snap };
}

if (require.main === module) {
  server.listen(PORT, () => console.log(`server listening on http://127.0.0.1:${PORT}`));
}

module.exports = { server, publish, pseudonym, PORT };
