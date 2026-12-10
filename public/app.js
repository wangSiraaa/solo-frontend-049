/* 泥石流教育展前端：仅负责视图切换、场次加载、回执回查与问卷提交。
   任何“下载/导出”逻辑都不在这里，而在 lib/export.js 中，选场后才动态加载。 */
'use strict';

const $ = (id) => document.getElementById(id);

// ---- 选项卡 ----
document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.pane').forEach((p) =>
      p.classList.toggle('active', p.id === `tab-${btn.dataset.tab}`));
  });
});

async function getJson(url, opts) {
  const r = await fetch(url, opts);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}

async function loadSessions() {
  const { sessions } = await getJson('/api/sessions');
  for (const sel of ['session-select', 'instructor-session', 'fb-session']) {
    const el = $(sel);
    sessions.forEach((s) => {
      const o = document.createElement('option');
      o.value = s.id;
      o.textContent = `${s.id}｜${s.date} ${s.time}｜${s.title}`;
      el.appendChild(o);
    });
  }
  return sessions;
}

const sessionsPromise = loadSessions();

// ---- 公开页：选场后才动态加载下载子程序 ----
let exportModulePromise = null;
function loadExportModule() {
  if (!exportModulePromise) exportModulePromise = import('/lib/export.js'); // 首次调用即首次网络请求
  return exportModulePromise;
}

$('session-select').addEventListener('change', async (e) => {
  const id = e.target.value;
  $('download-zone').classList.add('hidden');
  $('session-info').classList.add('hidden');
  $('publish-info').classList.add('hidden');
  if (!id) return;
  const sessions = await sessionsPromise;
  const s = sessions.find((x) => x.id === id);
  $('session-info').innerHTML =
    `<strong>${s.title}</strong><br>${s.date} ${s.time}｜${s.location}｜容量 ${s.capacity} 人`;
  $('session-info').classList.remove('hidden');

  const pub = await getJson(`/api/sessions/${id}/published`);
  const latest = pub.versions[pub.versions.length - 1];
  $('publish-info').innerHTML = latest
    ? `最新发布：v${latest.version}｜统计时点 ${latest.publishedAt}｜已发布匿名人数 <strong>${latest.anonymousCount}</strong><br>` +
      `内容哈希 <code>${latest.contentHash.slice(0, 20)}…</code>（共 ${pub.versions.length} 个历史发布可复核）`
    : '该场次尚未发布公开清单。';
  $('publish-info').classList.remove('hidden');

  if (latest) {
    await loadExportModule(); // 选场之后才请求 /lib/export.js
    $('download-zone').classList.remove('hidden');
  }
});

$('btn-download-public').addEventListener('click', async () => {
  const id = $('session-select').value;
  const mod = await loadExportModule();
  const info = await mod.downloadPublicRoster(id);
  $('dl-status').textContent =
    `已下载 ${info.fileName}（${info.bytes} 字节），内容哈希 ${info.sha256.slice(0, 16)}…`;
});

// ---- 回执回查（仅本人） ----
$('btn-lookup').addEventListener('click', async () => {
  const id = $('receipt-input').value.trim();
  const out = $('receipt-result');
  try {
    const r = await getJson(`/api/receipt/${encodeURIComponent(id)}`);
    out.textContent =
      `场次：${r.sessionId} ${r.sessionTitle}\n时间：${r.date} ${r.time}\n地点：${r.location}\n` +
      `姓名：${r.name}\n状态：${r.status}\n我的化名（用于核对公开清单）：${r.pseudonym}`;
    out.classList.remove('hidden');
    $('withdraw-zone').classList.toggle('hidden', r.status === 'withdrawn');
  } catch (e) {
    out.textContent = `查询失败：${e.message}`;
    out.classList.remove('hidden');
    $('withdraw-zone').classList.add('hidden');
  }
});

$('btn-withdraw').addEventListener('click', async () => {
  const id = $('receipt-input').value.trim();
  try {
    await getJson(`/api/receipt/${encodeURIComponent(id)}/withdraw`, { method: 'POST' });
    $('withdraw-status').textContent = '已撤回。请回到公开页，由教员重新发布后核对最新匿名人数。';
    $('btn-lookup').click();
  } catch (e) {
    $('withdraw-status').textContent = `撤回失败：${e.message}`;
  }
});

// ---- 教员入口（独立） ----
$('btn-download-instructor').addEventListener('click', async () => {
  const id = $('instructor-session').value;
  const token = $('instructor-token').value.trim();
  const status = $('instructor-status');
  if (!id || !token) { status.textContent = '请先选择场次并输入教员令牌。'; return; }
  const mod = await loadExportModule();
  try {
    const info = await mod.downloadInstructorRoster(id, token);
    status.textContent = `已下载教员名单 ${info.fileName}（${info.bytes} 字节）。`;
  } catch (e) {
    status.textContent = `下载被拒绝：${e.message}`;
  }
});

// ---- 现场反馈（只写不读） ----
$('btn-feedback').addEventListener('click', async () => {
  try {
    await getJson('/api/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: $('fb-session').value,
        score: Number($('fb-score').value),
        comment: $('fb-comment').value,
      }),
    });
    $('fb-status').textContent = '问卷已记录，仅用于现场统计，不会进入任何导出文件。';
  } catch (e) {
    $('fb-status').textContent = `提交失败：${e.message}`;
  }
});
