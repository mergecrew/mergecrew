# Fargate sandbox runner module

**Not functional yet.** This module provisions an ECS cluster and task definition for the runner's `fargate` sandbox driver (`RUNNER_SANDBOX=fargate`), which starts one ECS task per agent step. The runner refuses that mode at startup, because the driver can't run agent steps yet:

- The task's `/workspace` is an empty volume. The sandbox never receives the repository checkout, so build and test commands wouldn't see the code the agent reads and edits.
- Commands run through ECS Exec, which the task definition doesn't support as written (`readonlyRootFilesystem = true`), and the driver doesn't pass the cluster or the command's arguments to it correctly yet.

Use the runner's `docker` sandbox driver instead. The module and the `FargateDriver` (`packages/sandbox-driver/src/fargate-driver.ts`) stay for when the driver is supported. See [Runners § Fargate](../../../docs/runners.md#fargate).
