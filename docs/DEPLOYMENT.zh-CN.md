# 部署与恢复

[English](DEPLOYMENT.md)

为 Server 选择专用账号和固定状态目录。凭据、SQLite 数据、备份及 Runner 连接文件应放在共享项目之外。Node 要求见 [package.json](../package.json)，环境设置见 [.env.example](../.env.example)。

原生安装：安装 `homeagent-server`，在状态目录运行 `homeagent-server init`，审阅生成的环境设置，再在同一目录运行 `homeagent-server`。服务管理器也应固定该目录并安全注入环境。Runner 使用独立的 `homeagent-runner` 包，配对和自启动选项见 `homeagent --help`，项目访问在控制台配置。

源码安装依次运行 `npm ci`、`npm run build`、`npm run init`、`npm run server`。容器部署先审阅 [compose.yaml](../compose.yaml)，用 `node scripts/init.mjs` 初始化，再运行 `docker compose up -d --build`。宿主机没有 Node 时，可使用 [Dockerfile](../Dockerfile) 选定的 Node 镜像挂载源码目录运行初始化，并保持正确的宿主机文件归属。

公网部署需要稳定的 HTTPS 地址。可选择 Compose 代理配置、自建 [Nginx](../deploy/nginx.conf) 或 [Caddy](../deploy/Caddyfile)，或明确接受第三方隧道。按实际方案设置 `PUBLIC_URL`、域名和可信代理层数，保留 WebSocket 升级，并使明文上游只在私网可达。配对前验证 `/health` 和浏览器登录。隧道会把其提供商加入信任边界。

升级前备份，命令选项见 `node scripts/backup.mjs --help`；配置和会话密钥应另外安全保存。Server 和 Runner 一起升级，并检查健康、重连、权限、代表任务及重启恢复，不能仅凭容器存活判断成功。

先在隔离状态目录验证恢复，再替换生产状态。数据库和匹配配置中的凭据与会话信息都很敏感。修改结果不确定时先检查再重试。调整自启动或凭据前，应通过操作系统服务管理器保留恢复路径。
