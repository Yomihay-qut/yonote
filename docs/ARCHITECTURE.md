# 架构设计

Yonote 采用**离线优先（Offline-First）+ 轻量自托管单二进制**架构，Web、PWA、Windows 桌面客户端（Tauri v2）与 Android（Capacitor 8）共用同一套 React 前端代码；服务端通过 `go:embed` 直接内嵌前端资源，支持零前置环境变量的网页首次初始化（`GET/POST /api/setup`）。

## 系统总览

```mermaid
flowchart LR
    Client["Web / PWA / Tauri Desktop / Android\n(React 19 + TipTap 3)"] --> Local["Dexie / IndexedDB\n(本机记录与附件缓存)"]
    Local --> Sync["SyncEngine\n(内容哈希短路 + 增量拉取 + 附件秒传)"]
    Sync -->|"HTTPS + Bearer Token"| Server["Go 1.25 HTTP 服务\n(单二进制 + go:embed 前端)"]
    AI["MCP / AI 客户端\n(Streamable HTTP /mcp)"] -->|"Scoped Bearer Key"| Server
    Server --> SQLite["SQLite (WAL + FTS5)\n(records / history / shares / receipts)"]
    Server --> Blobs["内容寻址附件目录\n(blobs/{user}/{sha256})"]
    Server -->|"内嵌静态资源与 /s/{token} 分享页"| Client
```

## 核心设计

### 1. 离线优先与状态增量同步
- **本地优先读写**：编辑与排序先写入本机 IndexedDB（`web/src/store.ts`），无网络也可正常新建、修改、搜索与导出。
- **内容 SHA-256 哈希短路**：客户端对记录规范化内容计算 SHA-256（`syncedHash`）；未实质修改或改回原样时不标记脏数据，服务端也会用 `content_hash` 短路相同内容写入，减少冗余流量与历史快照。
- **增量拉取**使用 `sync_seq` 分配的递增版本号。服务端按 `records(user_id, version)` 查找变化，只有回执覆盖了每条变化的 ID 和版本，客户端才能跳过拉取。
- **幂等回执**按用户和 `opId` 保存 14 天。重试同一操作时，服务端返回原来提交的结果，包括自动合并或修正过的完整正文。
- **附件去重秒传**：上传前先计算文件 SHA-256 调用 `POST /api/attachments/check`，服务端已有相同内容块时直接复用。

#### 同步时如何保留两端的修改

| 阶段 | 状态变化 | 相关代码 |
| --- | --- | --- |
| 编辑 | 本地保存把正文和待提交操作写入同一事务。`base` 指向编辑时看到的版本。连续输入沿用原始基线。 | `store.ts` 中的 `save` |
| 上传 | 先处理文件夹，再处理正文，最后上传已确认笔记的附件。发送前登记操作 ID，便于断网后重试。 | `sync.ts` 中的 `pushOutbox`、`uploadAttachments` |
| 服务端提交 | 在同一个 SQLite 事务中写入正文、历史和回执。不同段落可自动合并，重叠修改保留被替换版本的冲突副本。 | `sync.go`、`mutations.go`、`merge.go` |
| 接收回执 | 按操作 ID 和记录 ID 校验整批回执。普通确认可推进本机编辑基线。含另一端修改的合并回执只更新已确认的快照，等待保存的新草稿仍用原基线。 | `sync.ts` 中的 `matchReceipts`、`store.ts` 中的 `applyReceipt` |
| 拉取 | 上传失败后仍接收其他笔记。遇到正在等待确认的本地修改时，继续翻页，但保留本地游标，以便重试后再读这页。 | `sync.ts` 中的 `pullChanges`、`store.ts` 中的 `applyPull` |

修改同步协议时，重点跑 `server/sync_replay_test.go`、`web/src/sync.test.ts`、`web/src/store.test.ts` 和 `web/src/editor.test.tsx`。回归场景包括服务器成功提交后响应丢失、重试前同一记录又被修改，以及编辑器仍在输入时收到合并结果。

### 2. 语义色彩令牌系统（`web/src/palette.ts`）
- 笔记纸张（`warm` / `sage` / `sky` / `lavender`）、字色（`amber` / `red` / `blue` / `green` / `purple` / `orange` / `gray`）与荧光高亮（6 色）均以**语义名**而非裸 Hex 持久化。
- 通过 CSS 变量在深浅主题、公开分享页、PNG 导出与打印间自动映射为 WCAG AA 达标色值，同时保持历史旧色值的无迁移向后兼容。
- 粘贴外部富文本时自动净化非站内杂乱 `color` / `background-color` / `font-family`，避免深色模式出现黑底黑字。

### 3. 真矢量 PDF 与多格式导出（`web/src/export.ts`）
- 导出前抽离编辑器纯净正文（剥离 UI 控件、同步勾选状态、内联本地 `blob:` 图片为 `data:` URL），组装标准 `@page` 无 Flex 流式打印文档。
- **Web / PWA**：通过隐藏 `iframe` 唤起浏览器原生矢量 PDF/打印引擎，真矢量、可选字、可搜索且自动分页。
- **Android APK**：通过 `@capgo/capacitor-printer` 调用系统原生 `PrintManager`，同样输出真矢量 PDF。
- **PNG 长图 & Markdown**：长图复用了同一份去杂质纯净正文，`MarkdownManager` 负责标准 Markdown 序列化。

### 4. Scoped AI API 与 MCP（`server/agent.go`、`server/mcp.go`）
- 支持签发独立前缀掩码展示的 Bearer Key，按权限（`read` / `write` / `todo`）和指定文件夹白名单严格鉴权。
- 提供 REST 接口（`/api/agent/*`）及 Streamable HTTP MCP 协议端点（`/mcp`），方便各类 AI 客户端安全读写笔记与待办。

## 关键源码目录

| 路径 | 职责 |
| --- | --- |
| `web/src/App.tsx` | 三栏/双栏/单栏响应式工作区、导航与主题控制 |
| `web/src/editor.tsx` | 编辑器界面、工具栏、查找与导出入口 |
| `web/src/use-note-draft.ts` | TipTap 实例、源码和富文本共用的草稿保存、输入法与远端更新 |
| `web/src/use-editor-viewport.ts`、`selection-scroll.ts` | 模式切换时恢复滚动位置、焦点、键盘避让与拖选滚动 |
| `web/src/palette.ts` | 语义纸张、字色、高亮注册表与旧色兼容映射 |
| `web/src/export.ts` | 纯文档构建器、Web/Android 真矢量打印与 PNG/MD 导出 |
| `web/src/store.ts` / `sync.ts` | IndexedDB 存储、内容哈希计算与增量同步引擎 |
| `web/src/settings/`、`HistoryPanel.tsx`、`SharePanel.tsx` | 设置、历史对比与分享 |
| `server/main.go`、`http.go`、`auth.go` | 服务启停、路由与前端资源、登录与会话鉴权 |
| `server/database.go`、`records.go` | SQLite 初始化、迁移、记录校验与持久化 |
| `server/sync.go`、`mutations.go`、`merge.go` | 批次事务与游标、单次写入与重试、三方合并 |
| `server/history.go`、`cleanup.go` | 历史快照与搜索、彻底删除与定期清理 |
| `server/files.go` | 附件秒传/上传/下载、公开分享、设备与用户管理 |
| `server/agent.go` / `mcp.go` | Scoped AI API 与 Streamable HTTP MCP 服务 |

## 样式维护

`web/src/main.tsx` 按下表从上到下加载 `web/src/styles/` 中的样式。修改已有组件时，先找到它所属的文件和断点，在原规则内调整。

| 文件 | 负责范围 |
| --- | --- |
| `tokens.css`、`base.css` | 主题、导出配色、全局重置、通用控件 |
| `workspace.css`、`cards.css` | 页面分栏、抽屉、移动端转场、笔记卡片和拖放 |
| `editor.css`、`note-content.css` | 编辑器布局与工具栏、富文本、源码、表格和附件 |
| `overlays.css`、`settings.css`、`history.css` | 弹窗与菜单、设置面板、历史对比 |

各模块的响应式规则和打印规则集中在文件末尾。`npm test` 会检查同一媒体条件下重复的选择器组，并验证隐藏的编辑器和工具栏退出布局。调整断点时，在 700px 和 1150px 两侧检查布局，并复查打印预览。
