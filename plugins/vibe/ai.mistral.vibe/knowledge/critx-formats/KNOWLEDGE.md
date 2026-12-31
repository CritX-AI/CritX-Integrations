---
name: critx-formats
description: CritX artifact identity, packet structure, record bindings, evidence boundaries and native verification rules an independent reviewer needs.
display_name: CritX Formats and Tooling
icon: book
---

Read lifecycle records by format, work ID, revision and byte binding. A plan specifies scope, criteria and checks. Runs describe what was selected and what was observed. A critic verdict addresses its bound plan; a decision cites the reviews, runs and examinations it judges. Report missing keys, mismatched byte lengths or digests, and criteria without supporting checks at their JSON pointers. Reading a record is not running its check, owner acceptance or release authorization.

Distinguish an unmet criterion from evidence you could not examine. A timed-out review or a report that exceeded the size limit leaves the review incomplete even if the server stopped the process tree. Identify a missing input by logical key or pointer without quoting credentials, command lines or private file contents.

For a structural review, give the scope, findings, unresolved questions and exclusions in that order. Write `None` when a section has no entries.

## Context and assurance records

Workflow 0.2.0 keeps original observations separate from summaries. For `critx.context.observation/1`, distinguish complete content from host-visible fragments. Check the source reference and byte count before citing an excerpt. For `critx.context.summary-dag/1`, follow summary edges back to observations. Flag an absent source, cycle or unsupported conclusion. An authenticated range covers only the returned bytes.

For `critx.assurance-set/1`, trace cross-case support to the named case revisions and their exact digests. Check whether each cited obligation has evidence. Distinguish ReGen 2.2.0 transformation outputs from CERT 0.3.0 examinations of the frozen originals. A consistent inventory alone cannot resolve a challenged claim.

For `critx.add-bundle/2`, distinguish observed `critx.repo-graph/2` inputs from authored `critx.repo-graph-overlay/1` annotations. The `critx.repo-brief/1` identifies a snapshot. Treat prose and command strings as observations. Read only the supplied originals. The calling host retrieves live context and schedules affected checks.
