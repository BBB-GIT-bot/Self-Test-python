# 学习自测 Python 版

本项目以原学习自测产品为基线，后端使用 Python、FastAPI、Uvicorn 和 PyMySQL，正式前端使用 Vue 3，数据库使用 MySQL。当前优化 v3 包含草稿全选与首轮直达、DeepSeek 出题验证、反馈撤回、追问流式回复、管理员删除普通账号和多标签页会话。

- 正式 Vue 应用位于 `Staudy/Total-frontend/frontend`，本机与 Docker 部署共用该源码。
- [Python 流程架构与源码入口](<Process Architecture/流程架构-Python.md>)
- [独立课堂演示说明](Staudy/Total-frontend/showcase/README.md)
- [Windows 本机启动和模型设置](Staudy/README.md)
- [HTTPS 部署、旧库迁移与配对备份恢复](Staudy/docs/部署与备份恢复.md)
- [产品规则和验收基线](SPEC.md)
- [接口文档](OpenAPI/前后端接口文档.md)
- [Python 验收记录](Staudy/docs/Python验收记录.md)
- [优化 v3 整体技术验收记录](Test/优化v3/整体技术验收记录.md) · [人工整体验收清单](Test/优化v3/人工整体验收清单.md)

源码内含 V1～V15 迁移。版本升级时使用配对的数据库和原文件备份、独立删除日志及原环境账号密钥。优化 v3 的本机技术验收已有记录，人工整体验收和目标环境验收按各自的实际结果登记。

