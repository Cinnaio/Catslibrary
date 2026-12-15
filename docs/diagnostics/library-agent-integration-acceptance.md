# 书库 Agent 七阶段综合验收

2026-12-15 · API 1.28.0、Web 1.27.0、iOS 1.13.0（59）源码候选。对应[书库 Agent 路线图](../library-agent-roadmap.md)。本次在 `51f7201f` 和 `d86a55ef` 的基础上检查各阶段之间的数据传递。

## 从找灵感到确认改稿

`api/src/routes/ai-agent.test.ts` 中的 `carries an author decision through all seven stages` 在同一份隔离 PGlite 数据库中调用书库路由、作品助手服务和写作接口。使用虚构账号、本地原创样本和预设模型答复，fetch 已替换。作品助手的工具及选段参数由测试指定。

| 操作 | 核对结果 |
| --- | --- |
| 无书讨论重逢 | 没有自动引入原章 |
| 检索《关山》后半章的“驿卒折起青铜路引”并固定片段 | 读取的证据含原句，起点大于零 |
| 在《听潮修表铺》保存项目参考“用停顿代替解释” | 客户端伪造的位置和标签无效。服务端按对话证据和原章版本记录起止位置，来源字段不保存片段正文 |
| 保存人物资料和待讨论试写“铃响时，阿遥还捏着游丝。” | 建书预览可核对来源，人物进入创作约定，项目参考单列。预览时尚未创建作品 |
| 确认建书后接续试写 | 原试写为未发布草稿。续写请求含试写、借鉴手法，参考说明保留排除项。本书证据为空，写作上下文和续写请求均未出现外书检索原句 |
| 只读审阅“她抬头看了一眼。”，另开一轮限定改写 | 审阅和建议预览均未改变草稿。该轮清空参考后仍按阿遥的知情表提醒核对 |
| 确认采纳 | 仅选中句被替换。原试写和外书原章保持原样，新书仍无已发布章节 |

## 边界与恢复

- 位置保存为从零开始、右端不含的 UTF-16 区间。界面从 1 开始标记范围。新卡和建书预览有位置，历史卡缺少位置时保留章名。项目卡随作品传递作者所写的参考内容、范围和排除项。直接选用跨书原文卡时，所选节选仍会进入参考区。
- 恢复失败对话时，外书原文版本或可见性失效、项目参考被停用或修订后，服务端返回 409。原任务和历史内容保留。测试验证源章改稿后未创建新任务或调用模拟模型。单独的手写卡归档恢复用例仍通过。
- 仅知情表也可触发新稿和改写建议的提示。比如“阿遥收起镊子，仍不知道钥匙在柜底。”符合未知状态，因人物与秘密同时出现仍提示核对。已知或未提到关键信息的对照样本无提示。只检查实际带入的卡片和输出文字，改写检查针对返回的建议，不能判断语义或覆盖整本书。
- 12001 字试写预览给出提醒，完整内容仍可保留。局部改写采纳后全文上限仍为 12000 个 Unicode 标量。

## 本地检查

API 10 个文件 266 项、Web 9 个文件 84 项全通过。API、Web 类型检查和生产构建通过，迁移 127 的构建副本与源码 SHA-256 一致。变更文件 ESLint 无错误，`LibraryChat.tsx` 的 7 条 React Hooks 警告与改动前数量一致。Web 构建提示部分分块超过 500 kB。`LibraryChatView.swift` 通过 tree-sitter 语法解析。

~~~powershell
npm run test -w api -- src/routes/ai-agent.test.ts agent-chapter-plan.test.ts agent-retrieval.test.ts agent-writing-references.test.ts agent-writing-studio.test.ts library-notebook.test.ts rewrite.test.ts writing-prompt.test.ts library-search.test.ts src/db/migrations.test.ts --maxWorkers=2 --minWorkers=1
npm run test -w web -- LibrarySearch.test.tsx AiAgentChapterPlan.test.tsx AiAgentChapterEdit.test.tsx AiAgentTextReview.test.tsx AiAgentWritingWorkflow.test.tsx agent-task-state.test.ts LibraryChat.test.tsx AiAgentWritingReferences.test.tsx AiAgentPanel.test.tsx --maxWorkers=2 --minWorkers=1
npm run typecheck -w api
npm run typecheck -w web
npm run build -w api
npm run build -w web
~~~

本轮未使用用户的第三方 API、真实书库或生产数据库，未推送或部署。模拟响应只能验证数据流和权限。真实模型的工具选择、跨书语义隔离、文风与长篇质量、真实书库检索盲评及 PostgreSQL 生产负载待另行验证。当前 Windows 环境未执行 Xcode 构建、XCTest、签名打包或设备验收。

分阶段记录可查阅[人物与项目](library-agent-stage34-acceptance.md)、[建书与作品助手](library-agent-stage56-acceptance.md)和[全库检索](library-agent-stage7-acceptance.md)。
