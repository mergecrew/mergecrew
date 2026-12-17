# Mergecrew runner chart (Kubernetes sandbox driver)

**Not supported yet.** This chart runs the runner with `RUNNER_SANDBOX=kubernetes`, which starts one Job per agent step in a sandbox namespace. The runner refuses that mode at startup: the sandbox Jobs don't receive the repository checkout, so an agent's build and test commands wouldn't see the code it reads and edits. Use the `docker` sandbox driver instead.

The chart, the `K8sDriver` (`packages/sandbox-driver/src/k8s-driver.ts`) and its settings stay for when the driver is supported. See [Runners § Kubernetes](../../../docs/runners.md#kubernetes).
