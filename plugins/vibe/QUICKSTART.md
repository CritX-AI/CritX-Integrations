# Try the Vibe integration

1. From the repository root, run `python3 ci/compat plugins/vibe` (PowerShell: `python ci/compat plugins/vibe`). The fixture uses Vibe's resolver in a disposable profile, then asks the plugin server for its tool list and refusals for an unknown tool and an unauthorized verification request. No review prompt is sent.
2. For normal use, follow the [Vibe guide](README.md) to select the plugin. `/independent-review PATH` requests a structural reading, not a native record check or an independent verdict.
