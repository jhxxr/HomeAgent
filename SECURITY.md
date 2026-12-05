# Security

HomeAgent is intended for one operator controlling the Server and Runner accounts. Trust the Server, installed CLIs and programs you permit to run. File and project policy is not an operating-system sandbox: an allowed program can exercise its account's privileges. Use a separate account, VM or container when that boundary matters.

Treat project content and model output as untrusted data. Keep connection files, model credentials, backups and database files outside directories exposed to agents. Grant clients only the projects and capabilities they need. Review the actual command or file snapshot when approving a mutation; consent does not make hostile content safe.

Public deployments need a stable HTTPS origin and correctly configured proxy trust. External model services receive the data sent to them. Optional tunnels and notification providers introduce their own trust and retention policies. No subscription, compatibility or account-safety guarantee is made here.

If a mutation's outcome is uncertain, inspect its state before retrying. Keep recoverable backups before upgrades; do not replace production data with a sample database or copied deployment secret.

Report vulnerabilities through the repository's private security reporting facility when available. Otherwise contact the maintainer privately before publishing exploit details. Include affected versions, a minimal reproduction and sanitized impact; never include live tokens, private files or access to a real deployment in a public issue.

[Executable authorization and validation contracts](docs/contracts.json) · [Deployment](docs/DEPLOYMENT.md)
