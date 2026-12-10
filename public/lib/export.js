/* 下载子程序：仅在用户选定场次后由 app.js 动态 import 加载。
   公开匿名清单与教员实名名单是两个相互独立的请求与下载通道。 */
'use strict';

async function sha256Hex(buf) {
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function triggerDownload(bytes, fileName, mime) {
  const blob = new Blob([bytes], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/** 公众通道：GET 公开匿名清单（无 Authorization 头，服务端也不校验令牌） */
export async function downloadPublicRoster(sessionId) {
  const r = await fetch(`/api/sessions/${sessionId}/roster.txt`, { cache: 'default' });
  if (!r.ok) throw new Error(`公开清单不可用：HTTP ${r.status}`);
  const buf = new Uint8Array(await r.arrayBuffer());
  const fileName = `public-${sessionId}-roster.txt`;
  triggerDownload(buf, fileName, 'text/plain;charset=utf-8');
  return { fileName, bytes: buf.byteLength, sha256: await sha256Hex(buf) };
}

/** 教员通道：携带 Bearer 令牌的独立请求，获取本场实名 CSV */
export async function downloadInstructorRoster(sessionId, token) {
  const r = await fetch(`/api/instructor/sessions/${sessionId}/roster.csv`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (r.status === 401) throw new Error('教员令牌无效');
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const buf = new Uint8Array(await r.arrayBuffer());
  const fileName = `instructor-${sessionId}-roster.csv`;
  triggerDownload(buf, fileName, 'text/csv;charset=utf-8');
  return { fileName, bytes: buf.byteLength, sha256: await sha256Hex(buf) };
}
