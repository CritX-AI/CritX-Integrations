# Host observations

Use the [integration testing guide](../docs/integration-testing.md) to check a host in a disposable profile. `contracts.py` validates each `compat.json` against `compat.schema.json`, checks its native manifest and compares its case IDs with the selected catalog. `hosts.py` executes the operations. The [platform matrix](../docs/harness-matrix.md) summarizes the observations in `receipts/`.

Release qualification requires matching unit, harness and catalog SHA-256 digests and evidence that the host performed the declared operation. A local run without a catalog leaves `catalog_sha256` null.

## Receipt status and step actors

Each current receipt names one operation and target. Its `actor` must agree with the corresponding entry in `performed_by`. A `passed` observation records host execution. A direct event, adapter or server call earns `observed_with_harness`. Pi and OMP must display the current snapshot before the checker requests the command list. Inspection requires a second notice and the matching command response. Each receipt records the applicable product versions and executable digests, including the Workflow MCP server for client calls. The renderer leaves older or unmatched observations historical.

`performed_by` maps each recorded step to its actor:

- `host`: the host process performed the step.
- `harness`: the checker performed the step, including calls to host libraries in its own process.
- `plugin server`: the plugin server performed the step after the harness started it.
- `not_observed`: the step was not observed.
