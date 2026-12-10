# 泥石流教育展 · 演练与报名服务

展馆演练的公开匿名清单、个人回执回查、教员实名名单三套通道严格分离，
修复“一张公开导出文件中混进报名详情”的问题。

## 访问分层（三条互不混同的通道）

| 角色 | 入口/接口 | 能看到什么 | 认证 |
| --- | --- | --- | --- |
| 公众 | `GET /api/sessions/:id/roster.txt` | 匿名清单：序号 + sha256 化名，**无姓名、联系方式、回执号** | 无 |
| 个人 | `GET /api/receipt/:receiptId`、`POST /api/receipt/:id/withdraw` | 仅本人记录（回执号为 40 位十六进制高熵秘密） | 持有回执号 |
| 教员 | `GET /api/instructor/sessions/:id/roster.csv` | 本场实名名单（独立 Bearer 令牌、独立文件） | Bearer token |
| 现场 | `POST /api/feedback` | 只写不读，仅现场统计，无任何读取/导出接口 | 无 |

## 不可变发布快照与撤回复核

- 每次发布把当时的匿名人数、统计时点、内容哈希固化到 `data/snapshots/<场次>-v<序号>.json`，只写一次。
- 撤回一笔报名后重新发布只新增 `v2` 文件；`v1` 字节与哈希不变，
  两个统计时点（如 13 人 → 12 人）可经 `GET /api/sessions/:id/published` 并列复核。
- 公开接口只返回 `version/publishedAt/anonymousCount/contentHash`，不含任何个人资料。

## 前端下载子程序的按需加载

- `public/index.html` 与 `app.js` 不含任何下载逻辑。
- 仅当用户选定场次后，`app.js` 才 `import('/lib/export.js')`；换场重用 ES 模块缓存，
  正常浏览软导航命中磁盘缓存（0 新增网络字节），条件请求返回 `304`。

## 目录与字节预算

- Web 服务器只暴露 `public/`（带路径穿越防护），`data/` 永远不可经 HTTP 访问。
- `public/` 总量约 12 KB（限额 173000 字节）；单份公开导出 775 字节（限额 81 KiB）。

## 运行

```bash
npm test          # 重建种子(24场/312报名/120同名张伟) → 发布快照 → 真 Chrome 端到端 31 项断言
npm start         # 仅启动服务 http://127.0.0.1:8080
```

端到端报告：`data/e2e-report.md`（断言、两份真实下载文件哈希、字节预算、请求记录、缓存重用）。
Chrome 运行库（无 root 环境）由 `scripts/fetch-libs.js` 解包到 `.chrome/libs`。
