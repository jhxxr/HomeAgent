# HomeAgent

[简体中文](README.zh-CN.md)

HomeAgent lets one operator delegate work to trusted development machines. Deploy the Server under your control, pair an outbound Runner, then connect an MCP client. Local execution uses the machine's signed-in CLI; external model providers still receive the prompts and tool results sent to them.

For a local trial:

```sh
npm install -g homeagent-server
mkdir homeagent-server
cd homeagent-server
homeagent-server init
homeagent-server
```

Open the Dashboard, pair a Runner installed with `npm install -g homeagent-runner`, and configure projects there. Keep Runner credentials outside shared directories. For public access, configure a stable HTTPS origin and reverse proxy before connecting clients.

- [Deployment and recovery](docs/DEPLOYMENT.md)
- [Connect an MCP client](docs/CLIENTS.md)
- [Operate the runtime](docs/RUNTIME.md)
  - In Agent, choose a model and an access mode for each turn: Read-only, Worktree or Full access.
- [Security boundaries and private reports](SECURITY.md)
- [Contributing and local checks](CONTRIBUTING.md)
- [Generated tool, protocol and limit contracts](docs/contracts.json)
- [Documentation audit and ablation evidence](docs/context-audit/REPORT.md)

The generated contracts describe the validated interfaces. The Dashboard and CLI help describe available operator actions. Native CLI support, subscription policies, client UIs and phone delivery require acceptance in the environment where you intend to use them; repository fixtures do not establish those outcomes.

This is a single-operator system. A trusted Server and permitted programs retain the privileges of their operating-system accounts; project permissions do not provide an OS sandbox. See [architecture rationale](docs/ARCHITECTURE.md) before exposing a machine you do not control.

[MIT License](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [Release history](CHANGELOG.md) · [Documentation index](docs/README.md)
