# CLI single-letter flag matrix (help-verified)

Evidence date: 2026-12-16. Method: `<cli> --help` on the installed binaries,
captured per CLI. This document backs tracker item X7 in
`naming-collisions-tracker.md`: single letters mean different things per CLI.

Absence of a flag in this table means "not observed in help output on the
evidence date", not "unsupported". Re-verify against the target CLI's own help
before relying on any short flag.

## Matrix

| CLI | `-p` | `-m` | `-s` | Other notable short flags |
| :--- | :--- | :--- | :--- | :--- |
| **agy** | `--print` | - (long only) | - (long only) | `-c` continue, `-i` prompt-interactive, `-r` conversation |
| **vibe** | `--prompt` | - (long only) | - | `-c` continue, `-v` version |
| **copilot** | `--prompt` | - (long only) | `--silent` | `-i` interactive, `-n` name, `-r` resume, `-C` directory |
| **pi** | `--print` | - (long only) | - | `-c` continue, `-r` resume, `-n` name, `-t` tools, `-nt` no-tools, `-nbt` no-builtin-tools |
| **codex** | `--profile` | `--model` | `--sandbox` | `-c` config, `-i` image, `-C` cd, `-a` ask-for-approval |
| **aider** | - | `--message` | - | `-c` config, `-v` verbose |

## Rules

- **Per-CLI validators only**: validate arguments against the target CLI's own
  help definition.
- **Never cross-CLI pattern-copy**: do not transfer flag conventions between
  tools (`-p` is prompt for agy/vibe/copilot/pi but profile for codex; `-m` is
  model for codex but message for aider).
- **Prefer long forms in new writers**: emit explicit long options
  (`--model`, `--sandbox`, `--prompt`, `--profile`) to avoid ambiguity.

## Not observed

Tracker X7 claims not confirmed by the help output on the evidence date:

- `-s` for `session`, `skills`, or `stop` in any of the six CLIs. Session flags
  are long-only in vibe (`--session-id`), copilot (`--session-id`), and pi
  (`--session`, `--session-id`, `--session-dir`). `-s` was observed only as
  `--silent` (copilot) and `--sandbox` (codex).
- `-m` for `model` outside codex. `--model` is long-only in agy, vibe, copilot,
  pi, and aider; aider uses `-m` for `--message`.
