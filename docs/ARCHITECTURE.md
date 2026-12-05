# Architecture rationale

[简体中文](ARCHITECTURE.zh-CN.md)

HomeAgent serves one operator across trusted Server and Runner accounts. Central durable orchestration lets development machines connect outward and keeps scheduling independent of a running CLI turn. Local execution keeps native CLI history with its engine. SQLite suits one host; independent Server replicas are not a supported coordination model.

The Server is trusted to administer Runner projects. Project content is advisory data, not authorization. Allowed executables retain the operating-system account's privileges; stronger isolation needs an account, container or VM boundary.

A queue acknowledgement establishes durable admission. A provider's delivery acknowledgement does not establish that a person read a message. An interrupted mutation may have happened; inspect it before retrying. Recovery must distinguish that uncertainty from an operation known not to have started.

Implementation structure is checked by [architecture lint](../scripts/lib/architecture.mjs). Tool schemas, protocol frames, default limits and memory bounds are [generated from code](contracts.json). Authorization, crash recovery and filesystem behavior remain behavioral contracts covered by their referenced tests. These mechanisms establish bounded local properties, not universal vendor or deployment guarantees.
