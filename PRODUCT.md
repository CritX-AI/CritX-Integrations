# CritX integrations

<!-- impeccable:product-schema 1 -->

## Platform

Editor, terminal and agent host. The [harness matrix](docs/harness-matrix.md) identifies the supported operations and the platforms on which each was observed.

## Users

Engineers check plans and inspect source records in the tools where they already work. Reviewers need to distinguish a check that found a problem from a check that could not examine the supplied bytes.

## Product purpose

Keep the user in the current task. After an edit, show the affected plan entry and the action that can resolve a refusal. When choosing a worker, distinguish the calling host from the harness that receives the brief.

## Operating context

[Integrations](README.md) supplies host adapters, [MCP templates](mcp/README.md) and the [delegation presets](delegation/README.md). Workflow owns plan and evidence semantics, worker dispatch and run records. A successful host interaction establishes only what that interaction exercised. The host cannot accept a delivery for the user or infer permission to publish it.

For [assurance-driven design](mcp/README.md#assurance-driven-design), engineers trace a challenged claim through the repository graph and a ReGen transformation. Workflow assigns implement-add and isolated review-add to different model families, with review-gpt and review-mistral available when Gemini authors the draft. Reviewers use CERT to examine the frozen evidence offline and return unresolved findings to the claim.

[ReGen](https://github.com/CritX-AI/ReGen/tree/main/extensions/regen-inspector) maintains preview inspection and VSCodium pairing for ReGen 2.2.

## Accessibility and control

Respect the host’s font, zoom, contrast, keyboard shortcuts and reduced-motion preferences. The [Argent tokens](themes/argent/README.md) are for local styling. Retain the source text and present a readable reason when an operation is unavailable. Installing one integration must not silently configure another. See the [presentation rules](DESIGN.md) for diagnostic labels and the [compatibility record](COMPATIBILITY.md) for tested scope.
