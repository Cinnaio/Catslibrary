# 部署指南

[返回文档导航](README.md)

## 部署

生产发布可使用独立 Linux 构建机或手动运行 GitHub Actions；两种方式均交付完整发布包。**不要在服务器上跑 `npm run build`**：生产机内存很小，`vite build` 会撞 V8 堆上限；而且 `vite build` 会先清空 `web/dist` 再打包，构建失败会直接把线上页面删空。

### 按需发布（GitHub Actions）

发布包验收、网站部署和 iOS 构建分别手动选择运行，推送或创建/更新 PR 均不会自动触发它们：

- 发布包验收：进入仓库 **Actions → Verify release package → Run workflow**，选择待验证分支；只构建、验证并保存发布工件，不连接生产服务器，也不需要 `DEPLOY_*` Secrets。
- 网站：进入仓库 **Actions → Deploy → Run workflow**，工作流分支选择 `main`，按下文参数构建核心＋私有书源并部署。
- iOS：进入 **Actions → Build and Test iOS (unsigned IPA) → Run workflow**，选择分支并运行；完成后下载 `Catslibrary-unsigned-ipa` 工件。
- 普通 CI 与备份集成检查继续按各自工作流的现有规则触发。

`.github/workflows/release-verify.yml` 同时支持手动运行与工作流调用。首次使用前须先把工作流推送到仓库默认分支，才能从 Actions 页面手动选择；远程执行使用所选分支的提交，不能验证尚未推送的本地修改。单独验收依次执行：

1. 按根目录 `.node-version` 安装固定 Node，运行类型、Lint 错误检查及认证、同步、就绪和发布失败恢复等关键回归；全量测试由独立 CI 执行
2. 在 Ubuntu 22.04 x64 runner 上构建 Web/API，校验首页引用的资源；API 注入同一源码 SHA、版本、锁文件摘要与必要迁移清单
3. `release:package` 在独立临时目录按原锁文件安装 API 生产依赖，连同固定 Node、Web/API 产物和 SHA-256 文件清单组成完整发布目录；不使用服务器旧 `node_modules`
4. 生成最终 `release.tgz` 和归档 SHA-256，再用生产端相同的 Python 校验器在新目录解包，复核文件清单、平台、源码 SHA、Node 策略与锁文件；使用解出的运行时再次验证依赖和 Sharp
5. 使用解出的发布包启动独立进程，在 CI 临时 PostgreSQL 16 上验证迁移、就绪、首页、入口资源和只读书目接口；确认原始归档未改变后上传工件

成功后的工件名为 `release-<完整 SHA>-<运行尝试次数>`，保留 14 天，包含 `release.tgz`、`release.tgz.sha256` 和 `release-manifest.json`。运行摘要显示源码 SHA、API/Web 版本、平台、Node、归档摘要与工件 ID。验证失败时不发布供部署使用的工件；验收成功不代表已部署或完成真实客户端验收。

公开包始终检查私有适配器标记和源码路径。维护者可为手动运行的 `main` 发布验收配置 Actions Secret `CATSLIBRARY_LEGACY_SOURCE_HOSTS`，额外检查产物是否包含私有域名。该值只传给构建后的检查步骤。本地可在私有环境设置同一变量后执行 `node scripts/check-public-source-build.mjs`。

### GitHub 页面一键合并部署（私有实例默认入口）

在公开核心仓库 **Actions → Deploy → Run workflow** 操作，工作流分支固定选择 **main**；待部署核心版本通过参数选择。整个任务使用标准 Ubuntu 22.04 GitHub 托管 runner，私有书源仓库保持私有。不要改用付费大型 runner。

| 参数 | 默认值 | 含义 |
| --- | --- | --- |
| core_ref | main | 要构建的核心分支、标签或完整 SHA；开始时固定版本 |
| adapter_ref | 留空 | 保留线上当前书源 SHA；显式填写 main 等版本才更新书源；首次安装使用私有 main |
| build_only | 不勾选 | 默认构建验收通过后部署；勾选时只读取线上版本、构建和验收，结束后删除临时包 |
| core_history_transition | 不勾选 | 按已核对的私有提交映射执行一次指定的核心版本切换 |

主仓库 Settings → Secrets and variables → Actions 需要以下配置：

| 类型 | 名称 | 用途 |
| --- | --- | --- |
| Variable | PRIVATE_SOURCES_REPOSITORY | 私有适配器仓库的 owner/repo |
| Secret | PRIVATE_SOURCES_SSH_KEY | 新建的专用只读 Deploy Key 私钥；公钥只绑定适配器仓库，禁止启用写权限 |
| Secret | PRIVATE_SOURCES_KNOWN_HOSTS | 从可信 GitHub 官方来源核对的 github.com SSH 主机密钥 |
| Secret | DEPLOY_HOST / DEPLOY_USER | 生产 SSH 主机与部署用户 |
| Secret | DEPLOY_SSH_KEY | 专用生产发布私钥 |
| Secret | DEPLOY_KNOWN_HOSTS | 预先核对的生产主机密钥 |

现有四个 DEPLOY_* Secrets 可以沿用。私有拉取使用独立只读密钥；不要把个人 PAT 或个人 SSH 管理密钥作为拉取凭证。运行凭据仅在准备和发布步骤传入，npm、测试及构建子进程使用环境变量白名单，不继承 Secrets、GitHub 文件命令通道或调试注入选项。源码快照没有 Git 凭据。

流程在同一临时 runner 内依次读取协议 3 与线上双版本、固定两个仓库 SHA、完成类型/Lint/关键回归、构建完整包、重新解包验证 Linux 原生运行时、用独立 PostgreSQL 验收迁移和就绪，随后核对归档摘要并通过 SSH 直接传给 story。发布前及服务器锁内均校验预期线上双版本；不允许纯核心包覆盖私有实例，也不允许并发版本被静默覆盖。story 不运行依赖安装或构建。

**公开可见范围**：只输出固定步骤名称、通过/失败、核心提交、应用版本及归档摘要；私有子进程 stdout/stderr 捕获在临时目录，不回显原始异常，不上传 Artifact、不保存 Actions 缓存。结束时删除源码、日志、密钥和发布包；取消或机器异常时仍依赖 GitHub 临时 runner 销毁。adapter_ref 是工作流输入，运行管理员可查看，因此不要填写密码或其他秘密。分支名称本身若敏感，应保持留空或填写完整 SHA。

这是受信任维护者手动发布流程，不是执行不可信源码的沙箱。仅允许本仓库 main 的 workflow_dispatch；不要接入 PR、pull_request_target 或外部未审核代码，也不要为本流程打开 Actions runner 调试。构建工具由 main 的本次提交提供，core_ref 和 adapter_ref 必须是审核过的版本。

失败时公开日志保留失败阶段，完整私有诊断不会上传。需要看原始错误时，用已有独立构建机入口在私有环境复现，或在私有 Actions 额度恢复后运行私有验收；不要为了排查向公开日志追加 cat/tail。只构建运行不保留可下载包；重新运行会重新构建并验收，只有生产部署步骤成功才代表上线。

### 安装扩展书源的部署

私有书源静态编译进 API，单独保留旧文件不能兼顾新核心。**已安装私有书源的实例必须合并构建核心与适配器**。协议 3 在停止服务、执行包内代码及备份之前拒绝用纯核心包覆盖私有实例；主仓库 Deploy 已改为完整私有合并发布，独立 Verify release package 仍只验证纯核心包。

#### 无需 Actions 的合并部署（备用与私有诊断）

在本地核心仓库执行（Windows PowerShell、Linux 均可）：

```sh
npm run deploy:private
# 本次同时更新私有仓库时，显式选取已提交的新适配器版本：
npm run deploy:private -- --adapter-ref HEAD
# 只构建验收，保留归档，不切换线上：
npm run deploy:private -- --build-only
```

默认读取核心本地 `HEAD` 和**线上正在运行的适配器完整 SHA**；更新核心不会擅自升级或回退适配器。脚本只归档两个仓库已提交的快照，未提交的本地改动不进入包。先按需 fetch／提交源码；若本地缺少线上核心的 Git 对象，或目标核心不是线上提交的后继，脚本会拒绝，应先同步仓库。

#### Git 历史改写后的首次发布

先用私有备份与提交映射核对三个完整 SHA，`from` 是线上当前核心，`base` 是它在新历史中的对应提交，`to` 是本次审核过的目标核心。把这三个字段保存为仓库外的私有 JSON。发布前会核对线上 SHA 与 `from` 一致、目标 SHA 与 `to` 一致，并检查 `base` 是 `to` 的祖先。服务器仍在发布锁内核对原线上版本和归档摘要，失败时走原有回滚流程。

- 独立构建机入口使用 `--core-history-transition <私有 JSON 路径>`，首次先加 `--build-only` 验收。
- GitHub Actions 在仓库 Secret `CORE_HISTORY_TRANSITION` 存入同一份 JSON，手动运行 Deploy 时勾选 `core_history_transition`，并把 `core_ref` 设为记录中的完整目标 SHA。成功切换后移除这条授权记录，后续发布沿用普通祖先检查。

默认 `--private-repo ../Catslibrary-private-sources --build-host catr --deploy-host story`；可通过同名参数更换目录与 SSH 别名。SSH 必须已配置并登记主机密钥，使用 BatchMode 与严格主机校验。构建机须为独立 Linux 主机，安装 `.node-version` 指定的 Node（默认 `/opt/node-v<版本>-linux-x64/bin`，可传 `--node-bin`）、Python 3、tar、可免交互执行的 `sudo docker`，并预先准备 `postgres:18-alpine` 镜像（可传 `--postgres-image`）。生产机须先安装下文的协议 3 工具；脚本不会在生产机安装依赖或构建。

合并流程使用独立临时目录执行锁定依赖安装、核心和适配器类型检查、私有测试、Web/API 构建及标准 `release:package`，再从最终归档解包，验证清单／摘要／编译内嵌版本与真实 Linux 运行时，并在临时 PostgreSQL 容器验证迁移、就绪、首页、资源和书目。容器及其临时卷在结束时清理；成功下载后清理构建机目录，本地 `.tmp/private-deploy-*` 保留归档、清单、`plan.json` 与 `result.json`。构建失败保留远端临时目录用于排查。

上传后，发布锁内再次检查归档 SHA-256 和构建前读取的**核心＋私有书源两个版本**；任何一个发生变化都拒绝覆盖，需重新准备发布。`--build-only` 只表示包通过验证，只有 `result.json` 的 `deployed: true` 才表示本次脚本已完成发布并核对线上版本。此命令不触发任何 GitHub 工作流。

#### 私有 CI（额度恢复后可选）

已有私有工作流继续按双仓库指定提交构建：

1. 在私有构建工作区检出核心的指定提交，再将适配器的指定提交检出到 `api/private-sources/`。入口 `index.ts` 导出 `installedAdapters` 数组，元素使用 `api/src/services/scraper/sources.ts` 的 `ScrapeAdapter` 类型。
2. 使用 `.node-version` 的 Node 执行 `npm ci`。从两个检出目录分别取得完整提交 SHA，设置 `RELEASE_SHA`、`CATSLIBRARY_SOURCE_ADAPTER_SHA`，以及 `CATSLIBRARY_PRIVATE_SOURCES=1`，再运行 `npm run build`。发布清单会记录核心和适配器的提交。
3. 用 `npm run test:private --workspace=api` 运行适配器测试。它从私有适配器快照准备卸载兼容场景的域名配置，仅供测试进程使用。再用核心的 `npm run release:package` 和 `npm run release:smoke` 验收私有包，核对 `api/dist/release.json` 的 `sourceAdapterRevision` 与检出的适配器提交一致后上传到目标实例。

适配器仓库可运行随源码提供的 **Verify private release package**。工作流以指定的核心 SHA 和当前适配器 SHA 构建，在临时 PostgreSQL 上验收，并在私有仓库保存归档。

有历史书源账号的实例沿用原数据库和原 `SOURCE_ACCOUNT_ENCRYPTION_KEY`。切换前用数据库副本核对旧作品、章节、绑定和追更状态。可以用本地的 `CATSLIBRARY_PRIVATE_SOURCES=1` 构建验证适配器，正式归档需要两个源码提交的完整 SHA。

本地同步适配器后，在仓库根目录用 `npm run dev:private` 启动 API。日志会列出已加载的私有书源。Web 开发服务器可通过 `npm run dev:web` 启动。

### 服务器发布工具

`zhizhou-release`（仓库内 `scripts/catslibrary-release.sh`）使用协议 **3**，发布归档格式仍为 **2**。`--deployment-state` 只输出线上核心与适配器 SHA；`SHA --expect-current <核心或none> <适配器或none> --archive-sha256 <摘要>` 在锁内核对预期版本与原始归档。上传文件先复制到 root 独占写入的暂存目录，摘要与解包共用该快照，避免同 SHA 并发上传替换文件。其行为：

- 在站点所在文件系统内创建独立暂存目录；拒绝越界路径、软硬链接、特殊文件、重复路径、超限包以及清单不符的文件，核对平台、CPU、Node 策略、源码 SHA、完整摘要和锁文件
- 线上清单无法解析、私有版本字段非法、纯核心包覆盖已有私有书源、预期线上版本变化或指定的归档摘要不符时，在停服前拒绝；不提供自动卸载私有书源的绕过开关
- 在服务账号下执行随包 Node，核对编译内嵌版本与清单一致，再验证全部 API 直接依赖都来自包内，并实际运行 Sharp；操作系统／glibc／原生模块不兼容或 systemd 尚未使用新启动器时，在切换前拒绝
- 备份现有产物，停止服务后成组替换 `web/dist`、`api/dist`；依赖和运行时位于 `api/dist` 内，跟随代码一起切换。此流程存在短暂停机，不是零停机发布
- 启动后验证 `/api/ready` 返回的目标 SHA、数据库与迁移就绪状态，以及首页、入口资源和只读书目接口；停止、重启、目录切换或上述检查失败均触发恢复旧目录并重启
- 安装新版发布脚本后，每次成功发布只保留刚切换下来的 Web 和 API 回滚目录，并清理更早的 `dist.prev-*` 目录。首次成功发布也会处理旧命名格式的目录。失败时沿用原有回滚流程。压缩归档与数据库备份独立管理
- 回滚协议 2 版本时继续验证旧 SHA 和业务就绪；首次迁移若回退旧产物，只能使用旧 `/api/health` 存活检查。数据库迁移不自动降级，发布前仍须核对迁移兼容窗口与备份

`/api/health` 保留进程存活语义。新增 `/api/ready` 使用独立、限时的小连接池检查实际数据库、全部必要迁移及目录字段，并在备份维护期间返回 503；探针合并并发请求、短暂缓存结果，不依赖外部 AI 或邮件服务。响应只有就绪状态、API 版本、源码 SHA 与有限原因码，不返回连接串或原始异常。生产入口拒绝使用不匹配的 Node 启动。

历史数据库可能以 `006_scrape_source_connectivity.sql` 记录第 006 号迁移：就绪探针仅在 007 审计修复、010 连通性迁移均准确记账，且相关实际字段存在时兼容这一已知名称。保留原始迁移历史；不要通过改写记录或跳过就绪检查来处理发布失败。其他改名、缺失迁移及字段异常仍拒绝就绪。

### 发布前的一次性准备

**服务器**：从已审核的本次源码更新发布脚本、校验器、Node 策略及启动器。现有协议 1／2 工具没有本次保护；新入口和工作流会提前拒绝旧工具。以下是待运维执行的准备步骤，本地修改这些文件不代表服务器已更新。

先核对 `zhizhou.service` 的 `User`、`ExecStart`、环境配置与原 Node 路径。仓库内的脚本以 Catslibrary 命名，安装时沿用下方路径及服务名，兼容已有的 systemd、sudoers 和部署工作流配置。脚本默认站点 `/var/www/zhi-zhou`、用户 `cinnaio`、端口 8080；部署不同路径时统一修改脚本常量。启动器遇到旧产物会使用 PATH 中的 `node`，若旧服务使用其他绝对路径，应在启动器的旧版分支保留该命令，保证首次升级失败时可启动旧版本。服务器需具备 Bash、Python 3.10+、curl、tar、flock、runuser 和 systemd。

```bash
systemctl show zhizhou.service -p User -p ExecStart -p WorkingDirectory
sudo install -d -o root -g root -m 0755 /usr/local/lib/zhizhou
sudo install -o root -g root -m 0755 scripts/catslibrary-release.sh /usr/local/bin/zhizhou-release
sudo install -o root -g root -m 0755 scripts/catslibrary-start.sh /usr/local/bin/zhizhou-start
sudo install -o root -g root -m 0644 scripts/validate-release.py /usr/local/lib/zhizhou/validate-release.py
sudo install -o root -g root -m 0644 .node-version /usr/local/lib/zhizhou/node-version
sudo install -d -m 0755 /etc/systemd/system/zhizhou.service.d
printf '[Service]\nExecStart=\nExecStart=/usr/local/bin/zhizhou-start\n' | sudo tee /etc/systemd/system/zhizhou.service.d/release-runtime.conf
sudo systemctl daemon-reload
echo 'cinnaio ALL=(root) NOPASSWD: /usr/local/bin/zhizhou-release' | sudo tee /etc/sudoers.d/zhizhou-release
sudo chmod 0440 /etc/sudoers.d/zhizhou-release
sudo visudo -c
sudo /usr/local/bin/zhizhou-release --protocol-version  # 应输出 3
```

不覆盖原服务的 `User`、环境文件、数据目录和安全配置。新的 Node 与生产依赖由 CI 提供，服务器无需执行 `npm ci`。未来修改 `.node-version` 时也要同步安装该策略文件；旧策略会拒绝新运行时包。生产平台不是 Linux x64 时，应先调整 runner／原生依赖构建平台，不能强行使用不匹配的包。

把 Actions 的公钥追加到该账号的 `~/.ssh/authorized_keys`。可用 `restrict` 关闭转发和 PTY，同时保留工作流需要的上传与远程命令执行：

```
restrict ssh-ed25519 AAAA... github-actions-deploy@catslibrary
```

该密钥仍可执行部署账号的普通命令，提权受上述 sudo 规则约束；`restrict` 本身不限制来源 IP。若另行配置强制命令网关，须支持 SFTP 上传、协议查询、发布与只读验证，仓库未提供这样的网关。

**GitHub 仓库 Secrets**：

| Secret | 内容 |
| --- | --- |
| `DEPLOY_SSH_KEY` | 部署私钥（ed25519，OpenSSH 格式） |
| `DEPLOY_HOST` | 服务器地址 |
| `DEPLOY_USER` | 部署账号（需要能 `sudo -n` 执行 `zhizhou-release`） |
| `DEPLOY_KNOWN_HOSTS` | 经服务器控制台或其他可信通道核对指纹的 known_hosts 记录；必须匹配 `DEPLOY_HOST`，不直接信任未验证的网络扫描结果 |

### 手动部署

源码方式部署须使用 `.node-version` 指定的 Node 和匹配锁文件；生产更推荐上述完整发布包：

```bash
npm ci
npm run build          # 建议在内存充足的机器或 CI 上执行
DATABASE_URL=postgres://... node api/dist/index.js
```

- 前端产物在 `web/dist`。推荐让 Node 服务同时提供页面、静态资源与 API，并将站点请求反代到 API 端口（默认 8787）。前端产物必须随 API 一起部署；分离容器时通过 `WEB_DIST_DIR` 指向挂载目录。
- **搜索收录**：设置 `SITE_URL=https://你的正式域名`（只填 origin），通过 Node 页面入口访问时，首页和 `general` 小说详情提供可收录的初始 HTML、独立描述及 canonical。章节、后台、个人页面、查询参数页、`restricted` 和 `unknown` 详情输出 `noindex, follow`；缺省 `SITE_URL` 时全部 HTML 保持 `noindex`。`/sitemap.xml` 为分页 sitemap 索引，只列首页与 `general` 详情；`/robots.txt` 自动声明其地址。所有 API 响应附带 `X-Robots-Tag: noindex, follow`，公开渲染接口允许抓取，私有接口仍由权限校验保护。

  Nginx / OpenResty 推荐配置（在现有 HTTPS server 中替换页面的 SPA fallback；保留已有 TLS、限流等配置）：

  ```nginx
  location / {
      proxy_pass http://127.0.0.1:8787;
      proxy_set_header Host $host;
      proxy_set_header X-Forwarded-Proto $scheme;
      proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  }
  ```

  若由 Nginx 单独托管 `/assets/` 和 `/images/` 以节省 Node 流量，可以保留对应静态 location；`/`、`/novel/*`、`/read/*`、后台和个人页面，以及 `/robots.txt`、`/sitemap.xml`、`/sitemaps/*` 必须交给 Node 页面入口。`/fonts/` 也由 Node 提供，供 iOS 下载阅读字体。反代不得追加全站 `X-Robots-Tag: noindex`，HTML 与 sitemap 不应缓存，以便分级变更及时生效。Caddy 可使用 `reverse_proxy 127.0.0.1:8787`。

  部署后检查首页、general/restricted/unknown 详情、个人页面的实际 HTML 和 `X-Robots-Tag`，以及 sitemap 中的作品范围，再通过搜索引擎站长工具检查抓取和提交 sitemap。移除禁止规则不代表即时收录。
- **SPA fallback**：前端是单页应用，`/novel/:id`、`/read/:novelId/:chapterId`、`/bookshelf` 等均为前端路由，服务器上只有一份 `index.html`。直接刷新或从外站深链进入非首页路由时，静态服务器找不到对应文件会返回 404。需在静态站点配置中把找不到的路径回退到 `index.html`，交由 React Router 解析：
  - **Nginx / OpenResty**：`location / { try_files $uri $uri/ /index.html; }`
  - **Caddy**：`try_files {path} /index.html`
  - **Cloudflare Pages / Vercel / Netlify**：在平台配置里启用 SPA fallback（将所有非静态资源路由指向 `index.html`）

  以上是继续采用纯静态托管时的兼容配置，此模式保持 `noindex`，不启用服务端详情 HTML 与 sitemap。采用推荐 Node 页面入口时无需再配置静态 SPA fallback。
- 部署在 Nginx/Caddy/Cloudflare 等反代之后时设置 `TRUST_PROXY=1`，使 IP 限流与登录审计读取转发头。
- 服务端的 AI、图像、下载和抓取请求共用出站代理。Docker 中把以下变量传给 API 容器即可，环境变量优先于管理端保存的开发配置：

  ```yaml
  environment:
    HTTP_PROXY: http://host.docker.internal:7890
    HTTPS_PROXY: http://host.docker.internal:7890
    NO_PROXY: localhost,127.0.0.1,::1,postgres,redis
  ```

  **前提**：代理（Clash / Mihomo）必须开启「允许局域网连接」（allow-lan），否则只监听 `127.0.0.1`，容器无法访问。地址选择：
  - **Docker Desktop（Windows / macOS）**：容器经 `host.docker.internal` 访问宿主机，如上例。
  - **Linux Docker**：默认 bridge 网络下宿主机网桥网关一般是 `172.18.0.1`（以 `docker network inspect bridge | grep Gateway` 为准；compose 自定义网络的网关不同），此时把上述地址换成 `http://172.18.0.1:7890`。
  - **Windows 原生开发**：管理后台填写 `http://127.0.0.1:7890` 即可，无需环境变量。

  容器内验证（应输出 204）：
  ```bash
  docker exec -e https_proxy=http://host.docker.internal:7890 <api容器名> wget -q -O- -T 5 https://www.google.com/generate_204
  ```
  代理配置页可测试连通性、检查任意目标是否走代理（含命中的跳过规则）、并查看脱敏的最近出站日志；失败时会给出具体原因（如 `connect ECONNREFUSED/ETIMEDOUT host:port`），便于区分「代理不可达」与「目标经代理不可达」。
- 全部环境变量说明见 [.env.example](../.env.example)。
