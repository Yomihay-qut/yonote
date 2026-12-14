# Changelog

All notable changes to Yonote will be documented in this file.

## [v1.2.9] - 2026-12-14

### Fixed
- 设置页显示当前构建版本。分支名和拉取请求编号不再写入服务端或 Android 的版本名。
- 包含 1.2.4 之后的本地修复。切换 Markdown 源码和富文本时保留滚动位置，移动端拖选可连续滚动，隐藏的工具栏退出布局。
- 同步重试保留尚未合并的编辑基线，修复并发合并时纸张颜色和手动排序可能丢失的问题。

### Changed
- 按组件整理样式，合并重复规则，新增隐藏状态和重复选择器回归测试。
- 统一 Web、Go、Android 和 Windows 的产品版本，发布前校验标签、更新日志和内嵌页面版本。

## [v1.2.4] - 2026-12-05

### Fixed
- 图片预览支持点击照片外的留白关闭。图片上的拖动、双击和双指缩放照常可用。

## [v1.2.3] - 2026-12-05

### Fixed
- 只读分享页直接通过分享链接读取图片，并按笔记中保存的尺寸显示。

## [v1.2.2] - 2026-12-05

### Added
- 选中正文中的图片后，可以拖动右下角等比例调整大小。尺寸随笔记保存，也会随源码模式保留。

### Fixed
- 单击图片即可选中，Backspace 和 Delete 使用正文原有的删除与撤销流程。
- 图片预览独立于正文编辑区域，支持右上角关闭、Esc 和 X 键。

## [v1.2.1] - 2026-12-05

### Fixed
- 批量插入图片或文件时，按选择顺序保留整批附件，修复正文只留下最后一张图片的问题。

## [v1.2.0] - 2026-12-03

全面升级为 Typora 风格 Markdown 编辑体验：实现双向无损 Markdown 复制/粘贴、原生 GFM 表格编辑与前后端互通、以及 `Ctrl+/` 源码模式即时切换，彻底消除粘贴变纯文本与多余空行问题。

### Added
- **Typora 风格双向 Markdown 剪贴板（`web/src/markdown.ts` & `web/src/paste.ts`）**：复制选区时在 `text/plain` 写入规范 Markdown（同时保留 `text/html` 内部富文本切片），行内局部选区自动避免强加块级前缀；粘贴 Markdown 文本（含网页/AI 对话框外层壳包装 HTML）自动渲染为对应富文本结构，支持单换行软换行无损保留、`Ctrl+Shift+V` 纯文本粘贴与代码块字面量保护，并过滤多余空行与 `&nbsp;` 占位行。
- **GFM 表格全链路支持**：前端接入 `@tiptap/extension-table`（`TableKit`），支持粘贴/源码/工具栏插入表格、悬浮表格操作条（增删行/列、删除表格）及 H1–H6 标题与表格打印/导出样式；后端 `server/markdown.go` 同步补齐 GFM 表格双向解析、序列化与 FTS5 全文检索提取，MCP 与网页端完全互通。
- **源码模式切换（`Ctrl+/` / `Cmd+/`）**：支持在所见即所得与 Markdown 源码视图之间一键切换；只看不改返回时零损耗保留原始 ProseMirror AST，本地图片与附件路径通过 `attachments/<id>` 双向无损还原，遇到字体色/高亮等 Markdown 无法表达的样式时显示提示条，并接入防抖自动保存与远端同步。

### Changed
- **`.md` 导出引擎升级**：`web/src/export.ts` 复用统一 `serializeDocToMarkdown`，消除导出文件中的 `&nbsp;` 空段与多余连续空行，并完善四语（简中/英/日/韩）词条覆盖。

## [v1.1.2] - 2026-12-02

全面升级 MCP 长笔记整理体验：新增块级精准局部编辑、末尾倒读与篇内检索定位，并将写回执改为轻量 Diff，彻底消除长笔记小改动反复拉全文、手抄重写的 Token 与时间浪费。

### Added
- **MCP 局部精准编辑工具 `edit_note` & REST `POST /api/agent/notes/{id}/edit`**：支持按序批量 `edits: [{oldText, newText}]` 唯一匹配替换（可选 `expectedVersion` 乐观锁保护，批量失败原子回滚）；底层仅重解析受影响的顶层 ProseMirror 块，完整保留未触及正文与图片/附件/字体颜色等富文本节点。
- **`read_note` 末尾倒读与篇内定位**：新增 `tail` 参数（200–20000 字符倒序按行对齐读取文末，适合长日记/追加笔记）与 `query` 参数（篇内关键词定位，直接返回命中行号、字符偏移与上下文片段）。
- **`search_notes` 命中上下文摘要与总字数**：命中正文关键词时 `excerpt` 自动截取关键词前后上下文，并附带 `charCount` 便于 AI 选择合适的读取与编辑策略。

### Changed
- **MCP 写接口轻量回执**：`create_note`、`edit_note`、`update_note`、`append_to_note`、`append_daily_diary` 在 MCP 层不再吐回上万字完整正文，改为返回元信息、总字数、增删行数及精简 Unified Diff（超长自动截断）；`update_note` 同时支持可选 `expectedVersion` 并引导局部改动优先使用 `edit_note`。

## [v1.1.1] - 2026-12-02

根治多标签页/跨端并发编辑导致的无故冲突副本刷屏问题，新增服务端块级三方合并。

### Added
- **服务端 ProseMirror 块级三方合并（`server/merge.go`）**：发生版本冲突时，服务端从历史表读取 `base` 共同祖先，复用 `go-udiff/lcs` 对顶层块与元数据执行三方合并；互不重叠的编辑自动无损合入并完整保留富文本格式（加粗、字色、高亮、图片附件等），通过 compact receipt 立即回传合并后全文，仅在真正改动同一段落/同一字段时才保守生成冲突副本。
- **跨标签页同步互斥与广播（`web/src/sync.ts`）**：`SyncEngine` 接入浏览器原生 `navigator.locks` 防止同设备多标签页并发抢占 `outbox`，并通过 `BroadcastChannel` 同步最近同步时间戳。

### Fixed
- **修复编辑器 `baseVersion` 滞后 Bug**：`NoteEditor` 与 `TodoEditor` 在本地无未保存改动时及时随远端新版本及 `ownAckedVersion` 推进 `baseVersion` 并同步服务端合并后的全文，避免因 500ms 冷却期跳过版本推进引发连锁自我冲突。
- **冲突副本去重与防抖收紧**：服务端不再重复生成内容完全相同的冲突副本；文本编辑自动上传防抖由 10 秒缩短至 3 秒，显著压缩跨端碰撞窗口。

## [v1.1.0] - 2026-12-01

聚焦 AI 协作版本追溯、大文本粘贴流畅度、数据安全加固以及全仓架构瘦身。

### Added
- **Agent / MCP 单篇笔记历史与 Unified Diff**：新增 `GET /api/agent/notes/{id}/history`、`GET /api/agent/notes/{id}/diff` 与 `GET /api/agent/notes/{id}?version=...&historyId=...`，同步扩展 MCP 工具 `list_note_history`、`diff_note`（支持分段防截断）与 `read_note` 历史快照读取；历史表记录 `source` 与 `version`，严格隔离 `user` / `agent` 角色边界避免 5 分钟窗口互相覆盖。
- **大文本粘贴快速通道与智能清洗**：新增 `paste.ts` 粘贴管线，粘贴 57k+ 字符 / 1,200 段文本毫秒级完成且不产生多余空行，同时保留 HTML 合法行内换行、内部复制、代码块与链接粘贴体验。
- **Dexie v3 轻量本地搜索索引**：新增独立搜索投影表，支持旧库自动迁移回填，本地搜索不再每次全量反序列化完整富文本 AST。

### Fixed
- **切笔记草稿保护**：修复切换笔记时吞掉保存失败异常导致旧编辑器提前卸载的问题，写入失败时停留在原笔记并保留草稿重试。
- **本地永久删除共享附件改挂**：删除笔记时精确匹配节点引用，优先将共享附件改挂至存续可同步笔记，避免同步上传器跳过。

### Changed
- **成熟算法库替代手写 Diff**：后端切换至 `github.com/aymanbagabas/go-udiff` 适配层，前端切换至 `diff@9.0.0` 并加入大区间编辑距离/超时保护，消除重复行平移退化与极端倒序卡顿。
- **全仓架构与样式整理**：服务端拆分 `agent_*.go`、抽出 `purgeRecord` 并将鉴权活跃时间改为按分钟条件更新；前端拆散巨型组件为独立懒加载模块（`HistoryPanel`、`SharePanel`、`settings/*`、`StylePanel`、`editor-extensions`、`TodoEditor`、`Sidebar`、`FolderModal`），三层全局 CSS 合并整理为 `styles/*` 五个清晰模块。
- **渲染与动画优化**：历史面板按 860px 断点仅渲染当前端一套视图；Modal 高度过渡切换为纯合成层 `clip-path` 避免每帧 Layout 重排；优化长列表退场层克隆范围与视图切换入场动画。

## [v1.0.0] - 2026-11-24

首个正式版里程碑，新增完整多语言国际化支持。

### Added
- **全端四语国际化（`zh-CN` / `en` / `ja` / `ko`）**：基于 `i18next` + `react-i18next` 实现简体中文、English、日本語、한국어 完整界面翻译；首次启动自动跟随系统/浏览器语言（未命中时默认简体中文），并可在「设置 → 外观」随时手动切换。
- **全面区域化适配**：随语言实时联动 `<html lang>`、文档标题、中日韩原生系统字体栈、列表/编辑器/历史记录日期格式、导出与打印模板，以及后端常见错误提示的多语自动映射；新增 `i18n.test.ts` 自动化校验四语词条 Key 与插值占位符 100% 一致。
- **Windows 安装向导四语支持**：NSIS 安装程序支持简体中文、English、日本語、한국어；客户端窗口标题同步适配多语环境。
- **多语言仓库文档**：保留 [README.md](README.md) 默认简体中文，新增 [README.en.md](README.en.md)、[README.ja.md](README.ja.md) 与 [README.ko.md](README.ko.md) 并添加顶部语言导航栏。

## [v0.9.1] - 2026-11-24

完善全端普通用户开箱体验与 Release 产物划分。

### Added
- **Windows 桌面客户端（Tauri v2）**：新增 `desktop/` 轻量桌面端壳工程，Release 直接提供安装版 `yonote-windows-setup` 与绿色免安装版 `yonote-windows-portable`，双击即可打开独立窗口离线记笔记或连接自建服务器。
- **正式签名 Android APK**：为本开源仓库独立签发发布签名证书并自动打包 `yonote-android` APK，支持后续版本直接覆盖升级。
- **服务端真单文件 + 网页首次初始化**：Go 服务端通过 `go:embed` 内嵌前端静态资源，不再额外暴露零散 `web/` 文件；首次启动无需预先传环境变量，支持在网页/客户端直接初始化首个管理员账号（`GET/POST /api/setup`）。

### Changed
- **精简清晰的发布资产**：服务端仅保留 Docker 与 Linux（`amd64` / `arm64`）单文件发行包，移除容易误导用户的 Windows 服务端黑框程序与单独的 `web.zip`。

## [v0.9.0] - 2026-11-24

首个公开开源整理版（MIT License）。

### Added
- **社区开源规范与治理**：新增 MIT `LICENSE`、`CONTRIBUTING.md`、`SECURITY.md`、Issue/PR 模板与全新 `README.md` / `docs/ARCHITECTURE.md` / `docs/DEPLOYMENT.md`。
- **Docker 自托管支持**：新增多阶段 `Dockerfile`、`docker-compose.yml` 与 `.dockerignore`。
- **核心能力同步**：离线优先 + 哈希增量同步与附件秒传、语义深浅主题与纸张系统、Web/Android 真矢量 PDF 与导出、GitHub 风格历史 Diff、Scoped AI API Key 与 MCP `/mcp`。
