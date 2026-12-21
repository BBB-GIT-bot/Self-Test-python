# AGENTS.md

适用于学习自测 Python 版。后端位于 `Staudy/backend`，正式 Vue 位于 `Staudy/Total-frontend/frontend`。业务联调使用正式 Vue。

1. 开工前检查分支和工作区。用 [SPEC](SPEC.md) 确定产品行为及验收编号，用 [接口契约](OpenAPI/前后端接口文档.md) 核对请求、响应和兼容规则。[Python 流程架构](<Process Architecture/流程架构-Python.md>) 给出实际运行环境、模块入口和迁移方式。
2. 优化 v3 查 [需求](MRD/学习自测程序优化需求v3.md)、[开发计划](PLAN-优化v3.md)、[页面设计](Staudy/Total-frontend/Page/优化v3-正式Vue页面.pen) 和 [测试目录](Test/优化v3/README.md)。优化 v2 回归查 [需求](MRD/学习自测程序优化需求v2.md)、[开发计划](PLAN-优化v2.md)、[交互说明](Staudy/Total-frontend/Page/交互说明-优化v2.md) 和 [测试目录](Test/优化v2/README.md)。原业务用例见 [V3 回归](Test/README.md) 和 [优化 v1 回归](Test/优化开发/README.md)。
3. 接口沿用 `/api/v1`。服务端校验标签页会话、CSRF、角色、账号状态和资源归属。模型 API Key 限当前调用内存。修改反馈时核对本人读取、撤回、管理员回读和单题报告定位。
4. 数据变更在 `Staudy/backend/migrations` 追加版本，保留 V1～V15 文件和 Flyway 兼容历史（仅沿用表名与校验和格式，实际迁移由 `db.migrate()` 执行，运行时不依赖 Flyway/JVM）。涉及上传、删除或备份时同时核对原件与数据库，恢复覆盖两类删除记录重放。操作见 [部署与备份恢复](Staudy/docs/部署与备份恢复.md)。
5. 使用隔离库、独立资料目录和合成输入。先运行相关 Python 集成测试与 Vue 构建，再按用例验证正式页面或目标环境。技术验证、人工验收和公网验收按各自的实测证据登记。涉及公网发布、生产数据删除或覆盖、远程 Git 推送时按用户授权范围执行。
