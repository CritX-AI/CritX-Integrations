# CritX Argent

[`argent.json`](argent.json) defines the dark and light sRGB tokens in `critx.argent-theme/1`.
Colors provide visual structure. Keep verification results explicit in text.
Diagnostic text meets WCAG AA contrast (at least 4.5:1) on `void`, `surface` and `raised`.

From the repository root, render both variants with ReGen 2.2.

```sh
regen run --root themes/argent --evidence none
```

The output goes to `themes/argent/generated/`. To choose another directory under
`themes/argent/`, run `regen site --root themes/argent --config site.json --output NEW_DIR`.

Both `dark/` and `light/` contain four files for local use.

- `vscodium.json` supplies colors for a local VSCodium `contributes.themes` entry.
- `critx-argent-*.json` is an OMP palette for the `themes/` directory under the path printed by `omp config path`.
- `herdr.toml` supplies [herdr color overrides](https://herdr.dev/tui/docs/configuration/) for `[theme.custom]`.
- Source `ansi-env.sh` for `CRITX_ANSI_*` escape sequences in shell prompts or wrappers around Codex, Claude Code, Antigravity, Pi and Vibe. Use `CRITX_ANSI_RESET` after colored text.
