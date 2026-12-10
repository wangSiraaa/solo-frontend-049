/**
 * 种子数据：24 场合成泥石流演练 + 报名数据
 * 关键约束：恰好 120 个同名（张伟）且互相重合的报名，分布在各场次中
 * 所有数据均为合成数据，联系方式为虚构号段
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA = path.join(__dirname, '..', 'data');
const STORE = path.join(DATA, 'store.json');
const TOKEN_FILE = path.join(DATA, 'instructor.token');
const SAMPLE_FILE = path.join(DATA, 'sample-receipts.json');

fs.rmSync(path.join(DATA, 'snapshots'), { recursive: true, force: true });
fs.mkdirSync(path.join(DATA, 'snapshots'), { recursive: true });

const randHex = (n) => crypto.randomBytes(n).toString('hex');
const newReceipt = () => `rcpt_${randHex(20)}`;

// ---------- 24 场演练 ----------
const locations = ['一号展馆·避险报告厅', '二号展馆·疏散演练场', '泥石流科普广场'];
const sessions = [];
for (let i = 1; i <= 24; i++) {
  const day = 10 + Math.ceil(i / 2);            // 12 月 11 日起，每天两场
  const hour = i % 2 === 1 ? '09:30' : '14:00';
  sessions.push({
    id: `s${String(i).padStart(2, '0')}`,
    title: `泥石流避险合成演练（第 ${String(i).padStart(2, '0')} 场）`,
    date: `2026-12-${String(day).padStart(2, '0')}`,
    time: hour,
    location: locations[i % locations.length],
    capacity: 40,
    open: true,
  });
}

// ---------- 报名：每场 5 个张伟（24*5=120 同名重合）+ 8 个其他姓名 ----------
const otherNames = ['王芳', '李娜', '王强', '刘洋', '陈静', '杨帆', '赵磊', '孙悦'];
const registrations = [];
const iso = (d) => d.toISOString();
let zhangWeiCount = 0;
let sampleZhangWei = null;
let sampleOther = null;

sessions.forEach((s, si) => {
  for (let k = 0; k < 5; k++) {
    const rec = {
      receiptId: newReceipt(),
      sessionId: s.id,
      name: '张伟', // 同名重合：同场即有多个张伟
      contact: `138${String(10000000 + zhangWeiCount).padStart(8, '0')}`,
      createdAt: iso(new Date(Date.UTC(2026, 11, 1, 8) + zhangWeiCount * 60000)),
      status: 'registered',
    };
    registrations.push(rec);
    zhangWeiCount++;
    if (s.id === 's01' && k === 0) sampleZhangWei = rec.receiptId;
  }
  for (let k = 0; k < 8; k++) {
    const rec = {
      receiptId: newReceipt(),
      sessionId: s.id,
      name: otherNames[(si + k) % otherNames.length],
      contact: `139${String(20000000 + si * 8 + k).padStart(8, '0')}`,
      createdAt: iso(new Date(Date.UTC(2026, 11, 1, 12) + (si * 8 + k) * 60000)),
      status: 'registered',
    };
    registrations.push(rec);
    if (s.id === 's01' && k === 0) sampleOther = rec.receiptId;
  }
});

if (zhangWeiCount !== 120) throw new Error(`同名报名数应为 120，实际 ${zhangWeiCount}`);

// ---------- 现场反馈问卷数据（只供现场统计，绝不进入任何导出文件） ----------
const feedback = [
  { id: randHex(6), sessionId: 's01', score: 5, comment: '现场问卷标记 ONSITE-MARKER-9F3A 讲解清晰', createdAt: iso(new Date(Date.UTC(2026, 11, 11, 2))) },
  { id: randHex(6), sessionId: 's01', score: 4, comment: '现场问卷标记 ONSITE-MARKER-9F3A 疏散路线实用', createdAt: iso(new Date(Date.UTC(2026, 11, 1, 3))) },
  { id: randHex(6), sessionId: 's02', score: 5, comment: '现场问卷标记 ONSITE-MARKER-9F3A 互动充分', createdAt: iso(new Date(Date.UTC(2026, 11, 1, 4))) },
];

fs.writeFileSync(STORE, JSON.stringify({ sessions, registrations, feedback }, null, 2));

// 教员令牌（只写在服务端数据目录，从不进入 public/）
const token = crypto.randomBytes(24).toString('hex');
fs.writeFileSync(TOKEN_FILE, token);

// 测试用样例回执（合成数据）
fs.writeFileSync(SAMPLE_FILE, JSON.stringify({
  withdrawTarget: sampleZhangWei, // s01 的一名张伟，用于撤回演练
  otherPerson: sampleOther,       // s01 的另一名报名者，用于越权访问测试
}, null, 2));

console.log(`种子完成：${sessions.length} 场演练，${registrations.length} 条报名，其中同名“张伟” ${zhangWeiCount} 条`);
console.log(`数据文件：${STORE}`);
