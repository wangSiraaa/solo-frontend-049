/** 为全部场次生成首版不可变公开快照 */
const path = require('path');
const fs = require('fs');
const { publish } = require(path.join(__dirname, '..', 'server.js'));
const db = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'store.json'), 'utf8'));
for (const s of db.sessions) {
  const { snap, file } = publish(s.id);
  console.log(`${s.id} v${snap.version}: ${snap.anonymousCount} 人 -> ${path.basename(file)}`);
}
