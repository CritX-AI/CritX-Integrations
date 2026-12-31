---
name: CritX host integrations
description: Host controls, source references and diagnostic labels.
typography:
  host-editor:
    fontFamily: "inherit"
    fontSize: "1rem"
    fontWeight: 400
    lineHeight: 1.5
  host-terminal:
    fontFamily: "inherit"
    fontSize: "0.9375rem"
    fontWeight: 400
    lineHeight: 1.45
---

# Host presentation

## Overview

Keep source links, obligations and results distinct. Use the host’s existing controls, focus order and selection behavior.

## Assurance-driven design

Keep the claim ID and revision digest visible from the first challenge through offline examination. Each of the [six host catalogs](../mcp/README.md#assurance-driven-design) connects the same three servers. A plan hook checks the edited record without dispatching a worker.

| Decision | What the host should show |
| --- | --- |
| Which claim could fail? | On `critx-workflow`, use `critx_workflow_gsn` with `critx-assurance`. Show the isolated reviewer's challenge beside the goal or inference it disputes. |
| Which inputs changed? | Show the snapshot digest and brief handle at startup. Keep repository prose in tool data. Trace affected callers with `critx_repo_graph` and label a `critx_workflow_verify` preview separately from a completed check. Show input and output digests from `regen_convert` alongside any recorded loss. For runner changes, show the staging result from `critx-workflow infra setup` and the inventory check from `critx-workflow infra verify --bundle DIR` separately. |
| Who can change the design? | Show the calling host and [worker pair](../delegation/README.md#assurance-driven-design) separately. `implement-add` writes within its assignment in a linked worktree with Astra at `max`. Neon at `xhigh` reads that delivery in a fresh `review-add` session. For Gemini drafts, show the selected `review-gpt` or `review-mistral` route. Keep `critx_context` folds and `critx_memory` entries with the writer. |
| What did the examiner establish? | When `critx_cert_capabilities` lists `critx.add-bundle/2`, show the gates and inventory for the [reviewed candidate or design-only handoff](../mcp/README.md#examine-the-originals-offline). Display each `critx_cert_evaluate` outcome from `critx-cert` against the frozen `critx.inventory/1`. Distinguish an unavailable reader, a changed binding and a failed obligation. |

Return unresolved findings to the affected claim. Preserve the previous examination when a revision changes. The next review — including its evidence references — must identify the new bytes.

## Colors

Keep keyboard focus distinct from selection. The [Argent tokens](../themes/argent/README.md) map surfaces, text and accents to local colors. Always label diagnostics in text so readers can distinguish a failed check, a refusal and an unexamined input without color.

## Typography

The host owns the font, scale, zoom and terminal cell width. Use ordinary text for identifiers and results. Preserve an ASCII reading when a glyph is unavailable.

## Layout

Keep commands and status in the host’s own panes. Preserve navigation by keyboard, the insertion point and the area available for source text. Inspect normal and compact windows with selections, search matches, a diff, a diagnostic and an active input. Test focus and selected text against the actual background of each state, including terminal ANSI colors.

## Checks

- Check keyboard selection, long identifiers, reduced motion and forced colors in a disposable profile.
- Do not use the shell’s brand material, a source digest or a governance label as a proxy for a verdict. Do not start a model, open an editor URI or issue a release action to illustrate a visual state.
