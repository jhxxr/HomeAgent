# Deployment and recovery

[简体中文](DEPLOYMENT.zh-CN.md)

Choose a dedicated account and a fixed working directory for Server state. Keep secrets, SQLite data, backups and Runner connection files outside shared projects. Use the Node requirement in [package.json](../package.json) and the environment settings in [.env.example](../.env.example).

For a native Server, install `homeagent-server`, run `homeagent-server init` in its state directory, review the generated environment, then run `homeagent-server` there. A service manager needs that same working directory and its own secure environment. The Runner uses the separate `homeagent-runner` package; use `homeagent --help` for pairing and service options, then configure project access in the Dashboard.

For a source installation, run `npm ci`, `npm run build`, `npm run init`, then `npm run server`. To use containers, review [compose.yaml](../compose.yaml), initialize the environment with `node scripts/init.mjs`, then run `docker compose up -d --build`. A host without Node can run initialization inside the same Node image selected by [Dockerfile](../Dockerfile), mounting the checkout with appropriate host ownership.

Public deployments need a stable HTTPS origin. Choose either the Compose proxy profile, your own proxy using [Nginx](../deploy/nginx.conf) or [Caddy](../deploy/Caddyfile), or an explicitly accepted external tunnel. Set `PUBLIC_URL`, the domain and actual trusted proxy count for that choice. Preserve WebSocket upgrades and keep the unencrypted upstream private. Confirm `/health` and browser sign-in before pairing machines. A tunnel adds its provider to the trust boundary.

Back up before upgrades. `node scripts/backup.mjs --help` describes the checked backup command; securely retain configuration and the session secret separately. Upgrade Server and Runner together. Check health, reconnect, permissions, a representative task and recovery after restart. Do not infer success from a container being alive.

Restore into an isolated state directory first. Verify the database and matching configuration before replacing production state; retained credentials and session state are sensitive. An uncertain mutation needs inspection before retrying. Use your platform's service manager and retain a recovery path before changing startup or credentials.
