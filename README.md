> **免责声明**　部署者应对自己的部署、运营和使用行为负责，并确保有权导入、获取和分发相关内容。

**简体中文** · [English](README.en.md)

# ![Cat’s Library](docs/assets/readme/flower-library.webp)

Cat’s Library 是一个**自托管的中文小说书库**。把手头的小说导入站点，在浏览器和 iPhone 上接着读。想写下一章时，可以在创作工作区让 AI 参考前文和人物设定，帮你规划情节、起草正文。

[快速开始](#快速开始) · [服务器部署](docs/deployment.md) · [iOS 客户端](ios/README.md) · [发布与下载](https://github.com/Cinnaio/Catslibrary/releases)

## 主要功能

- **整理书库。** 在后台导入 TXT、EPUB、JSON 或 ZIP，预览并核对章节后入库。已配置有效书源的连载作品可以定时检查更新，书源支持取决于已安装的适配器。
- **跨设备阅读。** 在 Web 和 iPhone 登录同一站点的同一账号，即可同步书架、书签和阅读进度。阅读时可以调整字体、行距和纸面主题，也可以在书内搜索原文。iPhone 支持下载章节离线阅读。
- **管理私人书架。** 给收藏分组、置顶，或记下喜欢一本书的理由。私人分组和收藏理由随账号同步，仅自己可见。
- **用前文辅助写作。** 配置文本模型后，管理员可以按章节范围查看情节分析和人物关系，在对话里制定章节计划、续写或改稿。草稿可以反复修改，确认后才会发布。

## 快速开始

准备 Git、[`.node-version`](.node-version) 指定的 Node.js，以及一个可连接的 PostgreSQL 14 或更高版本数据库。

```bash
git clone https://github.com/Cinnaio/Catslibrary.git
cd Catslibrary
npm ci
npm run dev
```

1. 打开[本地安装向导](http://localhost:5173/install)，填写数据库连接信息并创建首个管理员。首次连接时会自动执行数据库迁移。
2. 登录后台，在侧栏打开「作品库」，点击「导入书籍」。选择 TXT 或 EPUB 文件，核对书名和章节后确认入库。
3. 回到书库，打开刚导入的作品，进入第一章开始阅读。

开发环境默认在 `5173` 启动 Web、在 `8787` 启动 API，Web 会将 `/api` 请求转发到 API 服务。也可以先按[环境变量示例](.env.example)配置数据库。

## 界面预览

![桌面书架里置顶的《纸月亮邮局》，以及手机网页上打开的第一章《雨停以前》](docs/assets/readme/interface-preview.webp)

查看原图 · [桌面书架](docs/assets/readme/bookshelf.webp) · [手机网页阅读器](docs/assets/readme/reader-mobile.webp)

## 部署与开发

| 想做什么 | 从这里开始 |
| --- | --- |
| 在服务器上运行自己的站点 | [部署指南](docs/deployment.md) |
| 为自己的站点构建 iPhone 客户端 | [iOS 构建与安装](ios/README.md) · [修改内置站点地址](ios/Catslibrary/Networking/ServerConfig.swift) |
| 配置模型、连载更新或备份 | [功能与配置](docs/configuration.md) · [对话创作](docs/ai-agent.md) |
| 开发 Web、API 或 iOS | [开发指南](docs/development.md) · [设计规范](DESIGN.md) |
| 查看版本变化和交付记录 | [更新记录](CHANGELOG.md) · [发布与版本管理](docs/releasing.md) |

仓库包含 React Web 前端、Hono API 和 SwiftUI 原生 iOS 客户端。iOS 客户端需要 iOS 26 或更高版本，为自己的站点构建时需先更改内置站点地址。

[完整文档索引](docs/README.md)

## 开源协议

本仓库的公开核心代码采用 [Apache License 2.0](LICENSE)。随附的第三方材料遵循各自的许可，例如[字体的 SIL Open Font License 1.1](web/fonts/OFL.txt)。独立仓库中的私有书源适配器以各自的授权条款为准。
