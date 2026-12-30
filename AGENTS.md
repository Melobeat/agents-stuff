## Agent skills

### Issue tracker

GitHub Issues in `Melobeat/agents-stuff`, managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Five canonical roles mapped to the default label strings: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` plus `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### Commits

Use Conventional Commits for every commit: `<type>(<scope>): <summary>` (for example, `feat(skills): add ...`). Use types such as `feat`, `fix`, `docs`, `refactor`, `chore`, and `test`; keep summaries imperative. Scope is optional but encouraged.
