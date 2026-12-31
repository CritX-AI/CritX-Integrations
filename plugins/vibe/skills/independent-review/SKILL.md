---
name: independent-review
description: Run structural CritX artifact reading in a fresh Vibe CLI child with read_file declared and return its report verbatim; the caller owns orientation and verification.
user-invocable: true
allowed-tools: bash
---

# Independent CritX artifact review

Wrap the Vibe CLI for structural reading in a **fresh child process** without
inlining this conversation's transcript. Declare `read_file` and non-interactive
flags. The child receives a frozen copy of the selected files, the model and provider
settings and a private profile that denies outside reads. Keep workspace
orientation, memory and affected checks in the caller.

The packaged knowledge covers Workflow 0.2.0 observation and summary records, assurance sets, ReGen 2.2.0 transformations and CERT 0.3.0 examinations.

## Input

The user supplies a path to a CritX artifact file or a directory of CritX
artifacts, and optionally a review focus. Treat the path exactly as given;
do not add context from the current session to the review.

## Procedure

1. Prefer the `vibe-review` MCP server's `review_artifacts` tool if it is
   available in this session (exposed under the plugin namespace `vibeReview`).
   Call it with `path` and, when provided, `focus`, `max_turns`,
   `timeout_seconds`, or `model`. Return its report to the user verbatim,
   without editorializing or merging it with your own analysis.
   Supply each argument once. The server requires nonempty sections for scope, findings, unresolved questions and exclusions in that order.
   Preserve a warning about missing format knowledge. If the tool returns
   `isError`, report the failure instead of presenting it as a review.
   On timeout or report overflow, the server attempts to stop the process
   tree and discards partial output.
2. If the review tool is unavailable, report that the plugin was not loaded. Do not silently switch model, provider or tool scope.
