# 学习自测 Python 版流程架构

适用于 `Self-Test_python` 的正式应用。现行产品行为及验收编号见 [SPEC](../SPEC.md)，HTTP 方法、数据字段及错误码以 [接口契约](../OpenAPI/前后端接口文档.md) 为准。

## 1. 运行与构建基线

| 层 | 当前源码与配置 | 运行方式 |
| --- | --- | --- |
| 后端 | `Staudy/backend/staudy`，Python 3.10+、FastAPI、Uvicorn、PyMySQL，依赖版本见 [requirements.txt](../Staudy/backend/requirements.txt) | 本机用独立虚拟环境运行 `python -m staudy serve`。容器以 Ubuntu 24.04 系统 Python 及虚拟环境运行同一入口，Uvicorn 配置为单 worker |
| 正式前端 | `Staudy/Total-frontend/frontend`，Vue 3、Vue Router、TypeScript 和 Vite，依赖版本见 [package.json](../Staudy/Total-frontend/frontend/package.json) 及 npm 锁文件 | 本机使用 Node.js 22.12+，默认监听 `127.0.0.1:5173`，代理 `/api` 至本机后端默认端口 8080。容器用 Node 24 从同一源码构建静态文件 |
| 数据与文件 | MySQL 本机验证覆盖 8.0.26，Compose 使用 `mysql:8.4`。原件存于配置的目录，数据库保存文件标识、哈希、状态、文本片段、来源及业务记录 | 部署使用数据库卷和原文件卷，删除日志与配对备份使用两个独立挂载 |
| 部署入口 | [Dockerfile](../Staudy/Dockerfile)、[Compose](../Staudy/compose.yaml)、[Caddyfile](../Staudy/deploy/Caddyfile) | Caddy 对外提供 HTTPS，托管 Vue 静态文件和路由回退，同源代理 `/api/*` 至 FastAPI。MySQL 仅连接内部网络 |

课堂演示使用 `Staudy/Total-frontend/showcase` 的浏览器模拟数据。应用联调使用正式 Vue。启动命令、环境变量和隔离测试入口见 [Windows 本机运行](../Staudy/README.md)。目标部署、升级和回退命令见 [部署与备份恢复](../Staudy/docs/部署与备份恢复.md)。

## 2. 请求、会话与持久化

- FastAPI 的应用生命周期执行迁移、初始化管理员、恢复中断任务，再启动存储、逐题截止和备份的后台轮询。业务路由集中在 `/api/v1`。`GET /api/health` 用 MySQL 查询反映数据库连接状态。请求统一生成 `X-Request-Id`，应用通过 JSON 或 SSE 返回结果。 [应用入口](../Staudy/backend/staudy/app.py) · [响应格式](../Staudy/backend/staudy/api.py)
- 服务端在单进程内保存会话。正式 Vue 用 Web Locks 检查标签页上下文占用，通过 `X-Tab-Context-Id` 和对应上下文的 `staudy_session_<UUID>` Cookie 访问会话。Cookie 使用 `HttpOnly`、`SameSite=Lax`、路径 `/api/v1`，HTTPS 部署启用 `Secure`。写请求验证 `X-CSRF-TOKEN`，受保护的业务路由同时校验账号状态、角色及归属。仅主动续期更新 30 分钟闲置截止，进程重启后重新登录。 [会话实现](../Staudy/backend/staudy/accounts.py) · [标签页上下文](../Staudy/Total-frontend/frontend/src/accounts/tabContext.ts)
- PyMySQL 连接采用 `utf8mb4`、UTC 及 `READ COMMITTED`。业务 UUID 在 MySQL 中用 `BINARY(16)`，API 使用 UUID 字符串。相关事务使用唯一约束、行锁、请求键或进度版本实现幂等与并发裁决。模型网络请求在业务事务外执行，结果提交时复核任务状态和资源归属。 [数据库事务](../Staudy/backend/staudy/db.py)

## 3. 功能实现分工

| 功能 | 后端实现与页面反馈 |
| --- | --- |
| 邀请、账号与反馈 | [accounts.py](../Staudy/backend/staudy/accounts.py) 核销邀请码、管理账号与会话，处理本人反馈、撤回和管理员回读。账号删除由 [operations.py](../Staudy/backend/staudy/operations.py) 停用目标账号并持久化独立签名记录 |
| 上传、资料与配额 | [uploads.py](../Staudy/backend/staudy/uploads.py) 登记草稿和文件，判断配额，保存原件并调度异步解析与清理。Vue 轮询文件状态，可选范围由 `READY` 决定。目录相对路径用于展示和定位。 [documents.py](../Staudy/backend/staudy/documents.py) 用 pypdf 提取 PDF 页文，用 python-docx 处理 DOCX 段落与表格，用 olefile 及 Word 二进制读取逻辑处理旧版 DOC，文本、代码及 Markdown 按行读取。解析受大小、文档复杂度和文本片段数量限制 |
| 模型探测、出题和判分 | [models.py](../Staudy/backend/staudy/models.py) 用 HTTPX 调用固定的 OpenAI、DeepSeek HTTPS 地址。DeepSeek 出题探测使用合成片段并复用题组校验。Vue 按账号保存浏览器模型配置，后端 API Key 仅用于内存中的当次调用。 [generation.py](../Staudy/backend/staudy/generation.py) 校验完整题组后发布，[grading.py](../Staudy/backend/staudy/grading.py) 保存主观判分状态 |
| 轮次、成绩与复习 | [rounds.py](../Staudy/backend/staudy/rounds.py) 保存题目激活、截止、作答和结算，[history.py](../Staudy/backend/staudy/history.py) 读取轮次和薄弱点，[question_details.py](../Staudy/backend/staudy/question_details.py) 提供来源和单题报告。[scheduled_review.py](../Staudy/backend/staudy/scheduled_review.py) 提供今日复习，排程自然日按 Asia/Shanghai 换算 |
| 题内追问 | [review.py](../Staudy/backend/staudy/review.py) 接收消息并登记任务。Vue 订阅 [followup_stream.py](../Staudy/backend/staudy/followup_stream.py) 支持的 SSE 增量。断线先回读原任务，已入库的完整回复从历史读取。订阅按当前标签页会话和任务归属校验 |
| 任务与恢复 | [jobs.py](../Staudy/backend/staudy/jobs.py) 管理有界模型执行器及任务状态。启动时恢复可继续的存储任务，将中断的出题、判分、追问标为失败，保留原轮、首次答文或原消息供重试 |

## 4. 迁移、备份与兼容

- [迁移目录](../Staudy/backend/migrations/) 当前包含 V1～V15。V1～V10 为初始版本 SQL，V11 增加单题报告，V12 增加复习排程，V13 增加账号删除，V14 增加反馈撤回，V15 为追问回合保存当前任务及事件序号。
- Python 的 `db.migrate()` 通过 MySQL 命名锁串行执行 SQL，使用 `flyway_schema_history`、文件名和兼容的 CRC32 校验和复用历史记录。`flyway_schema_history` 仅沿用 Java 版 Flyway 的表名和校验和格式；实际迁移由 Python 的 `db.migrate()` 执行，运行时不依赖 Flyway/JVM。遇到未知版本、失败记录、顺序缺口或校验不符时中止。新迁移从 V16 起追加。启动应用或恢复时执行迁移，也可运行 `python -m staudy migrate`。
- 数据库与原件按批次归档，配对清单记录 SHA-256。本机和容器都通过 `mysql`、`mysqldump` 客户端执行导入和导出。离线恢复验证配对清单，在空库及空原文件目录导入并迁移，再重放测试与账号删除记录。服务及离线备份恢复对同一原文件目录使用实例锁。
- 历史兼容点：数据库连接串接受 `jdbc:` 前缀（db.py:36）；创建测试的幂等摘要沿用 Java UUID 排序规则（uploads.py:413 的 `java_uuid_order`）。这些是为兼容 Java 版历史数据保留的实现，不代表运行时存在 Java 依赖。
- 旧账号、草稿、资料、作答、成绩和已完成追问按历史兼容规则读取。旧版不限时普通轮继续沿用原策略。回退使用切换前与当前构建匹配的配对备份。含 V13 账号删除记录的环境需验证回退实例能重放这些记录，再开放访问。 [操作手册](../Staudy/docs/部署与备份恢复.md)

## 5. 验收证据

早期数据迁移、解析与接口联调见 [Python 验收记录](../Staudy/docs/Python验收记录.md)。V1～V12 的优化 v2 联合验证见 [优化 v2 技术记录](../Test/优化v2/整体技术验收记录.md)。V1～V15 的空库、V12 升级与回退、V15 配对恢复、两类删除重放、本机 Caddy TLS 和真实 DeepSeek 样本见 [优化 v3 整体技术验收](../Test/优化v3/整体技术验收记录.md)。人工整体验收及公网目标环境的结果按对应验收记录登记。
