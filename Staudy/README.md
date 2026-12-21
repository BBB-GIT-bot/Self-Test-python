# Windows 本机运行

使用 Python 3.10 或更高版本、MySQL 8.0 或 8.4，以及 Node.js 22.12 或更高版本。准备一个空库（例如 staudy_py_dev）、一个有该库建表和读写权限的 MySQL 账号，以及新的本机存储目录；前端与旧版本在同一台机器一起跑时需要使用不同端口。

## 1. 安装 Python 后端

在 PowerShell 中执行：

    Set-Location E:\Self-Test_python\Staudy\backend
    python -m venv .venv
    .\.venv\Scripts\python.exe -m pip install -r requirements.txt

在同一个 PowerShell 窗口设置环境变量。把下列示例的数据库账号和初始登录密码换成自己的值。

    $env:STAUDY_DB_URL = 'mysql://127.0.0.1:3306/staudy_py_dev'
    $env:STAUDY_DB_USER = 'staudy_app'
    $env:STAUDY_DB_PASSWORD = '<新数据库密码>'
    $env:STAUDY_INITIAL_ADMIN = 'staudy_admin'
    $env:STAUDY_INITIAL_PASSWORD = '<初始管理员密码>'
    $env:STAUDY_API_PORT = '8080'
    $localRoot = 'E:\Self-Test_python\Staudy\.local'
    $env:STAUDY_STORAGE_DIR = "$localRoot\uploads"
    $env:STAUDY_DELETION_JOURNAL_DIR = "$localRoot\journal"
    $env:STAUDY_BACKUP_DIR = "$localRoot\paired"
    $env:STAUDY_ARCHIVE_ID = 'staudy-python-local'
    foreach ($dir in @($env:STAUDY_DELETION_JOURNAL_DIR, $env:STAUDY_BACKUP_DIR)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
        $marker = Join-Path $dir '.staudy-archive-id'
        if (-not (Test-Path -LiteralPath $marker)) {
            Set-Content -LiteralPath $marker -Value $env:STAUDY_ARCHIVE_ID -Encoding ascii
        }
    }

新库只需生成一次下列两把密钥。保存在只有自己可访问的本机配置中，下次启动和恢复时复用。使用旧项目的数据副本时，改用旧项目已经配置的两把密钥。

    $env:STAUDY_INVITATION_KEY = (.\.venv\Scripts\python.exe -c "import secrets,base64; print(base64.b64encode(secrets.token_bytes(32)).decode())")
    $env:STAUDY_FINGERPRINT_KEY = (.\.venv\Scripts\python.exe -c "import secrets,base64; print(base64.b64encode(secrets.token_bytes(32)).decode())")
    .\.venv\Scripts\python.exe -m staudy serve

启动时由 Python 执行 V1～V15 的版本迁移，并校验已有 Flyway 兼容历史（仅沿用表名与校验和格式，实际迁移由 Python `db.migrate()` 执行，运行时不依赖 Flyway/JVM）。新的管理员首次登录后需要改密。普通用户通过管理员创建的一次性邀请码注册。已有数据库继续使用数据库中的账号和密码。

## 2. 启动 Vue 前端

正式 Vue 前端位于 Total-frontend/frontend。Total-frontend/showcase 用于课堂演示，使用浏览器模拟数据。

另外打开一个 PowerShell 窗口：

    Set-Location E:\Self-Test_python\Staudy\Total-frontend\frontend
    $env:STAUDY_API_PORT = '8080'
    npm.cmd ci
    npm.cmd run dev

浏览器打开 http://127.0.0.1:5173。并行保留旧版时可为 Python 后端设置其他端口，同时把此窗口的 STAUDY_API_PORT 改成相同值，并以 npm.cmd run dev -- --port 5174 启动前端。

上传、续答、历史成绩和反馈可独立操作。真实出题、主观判分和追问需要在浏览器「模型配置」中填写所选服务商的有效 API Key 和模型，并在首次发送学习内容时确认授权。DeepSeek 的连接测试会用合成资料验证题组，已有实测结果见 [优化 v3 整体验收记录](../Test/优化v3/整体技术验收记录.md)。

## 3. 执行验证

- 「我的反馈」的双账号浏览器回归在正式前端目录执行 npm.cmd run test:feedback。设置 STAUDY_TEST_WEB_URL、STAUDY_TEST_ADMIN_ACCOUNT、STAUDY_TEST_ADMIN_PASSWORD，并通过 STAUDY_PLAYWRIGHT_CORE 和 STAUDY_BROWSER_EXECUTABLE 指定本机测试工具及浏览器。使用隔离库和测试管理员。

- 前端及后端运行时，在 Staudy/Total-frontend/frontend 执行 npm.cmd test，使用 npm.cmd run build 验证类型检查与生产构建。非默认端口通过 STAUDY_API_PORT 和 STAUDY_WEB_PORT 指定。
- 在 Staudy/backend 执行 .\.venv\Scripts\python.exe -m unittest discover -s tests -v 前，把 STAUDY_DB_URL 指到专用空测试库，库名须以 staudy_python_test 开头。测试会写入合成账号、资料、作答和反馈。配对备份和恢复测试要求能运行 mysql 和 mysqldump，测试数据库账号须拥有创建专用恢复库的权限。
- Python 测试与模拟模型取同一生产代码入口。使用真人服务时需要单独验证连接、出题、判分和追问。

