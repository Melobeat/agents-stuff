# agents-stuff

Local coding-agent tooling and portable Agent Skills: isolated child agents,
a web page reader, and search over your own session history.

## Extensions

These are [pi](https://github.com/earendil-works/pi) extensions:

| Path | Extension |
|---|---|
| [`pi-extensions/subagents/`](pi-extensions/subagents/README.md) | `subagent` / `subagent_control` tools: run isolated child agents foreground or in the background, from inline roles or reusable markdown definitions. |
| [`pi-extensions/webfetch/`](pi-extensions/webfetch/README.md) | `webfetch` tool: read a URL as clean markdown, text, or raw HTML, with chunking, a two-layer cache, and an SSRF guard. |

## Skills

Agent Skills are portable across agents that support the Agent Skills format.
The `general/` skills are agent-agnostic; the `pi/` skills rely on pi.

| Path | Skill |
|---|---|
| [`skills/pi/pi-sessions/`](skills/pi/pi-sessions/SKILL.md) | Search and traverse past pi session history: find sessions by topic/project/date, outline a transcript, read a bounded message range, and get the resume or fork command. |
| [`skills/general/grill-me/`](skills/general/grill-me/SKILL.md) | Interview the user about a plan, design, or idea until it is settled. |
| [`skills/general/skill-authoring/`](skills/general/skill-authoring/SKILL.md) | Create, audit, and improve Agent Skills, with validation and trigger-check scripts. |
| [`skills/general/test-driven-development/`](skills/general/test-driven-development/SKILL.md) | Test-driven development: small verified red→green→refactor cycles for features, bug fixes, and legacy code. |
| [`skills/general/ui-mockup/`](skills/general/ui-mockup/SKILL.md) | Create and compare browser mockups for software UI decisions and related interface visuals. |

## Install

### Skills

Install skills by linking each skill folder into your agent's personal skills
directory. `~/.agents/skills/` is a shared discovery location used by pi and
other agents; some agents also read their own directory (for example
`~/.claude/skills/` or `~/.codex/skills/`).

```sh
mkdir -p ~/.agents/skills
for skill in grill-me skill-authoring test-driven-development ui-mockup; do
  ln -s "$PWD/skills/general/$skill" ~/.agents/skills/$skill
done
```

Pi-specific skills go in pi's own skills directory:

```sh
mkdir -p ~/.pi/agent/skills
ln -s "$PWD/skills/pi/pi-sessions" ~/.pi/agent/skills/pi-sessions
```

Then restart your agent or reload its skills.

### Extensions

Pi loads extensions from `~/.pi/agent/extensions/`. Link the directories from
the repo root so edits here take effect in pi:

```sh
ln -s "$PWD/pi-extensions/subagents" ~/.pi/agent/extensions/subagents
ln -s "$PWD/pi-extensions/webfetch"  ~/.pi/agent/extensions/webfetch
```

Then restart pi or run `/reload`. `webfetch` needs its dependencies:

```sh
cd pi-extensions/webfetch && npm install
```

Pi extensions require pi. Node with native TypeScript type stripping is needed
for the extensions and tests (Node 24+ is known to work; tests use `node --test`).

## Usage

Pi extensions:

- `subagent` — spawn one or more tasks; each carries a role (or `agent` name),
  a task, and a required `context` brief. `subagent_control` lists, waits,
  steers, cancels, answers questions, and lists available definitions.
- `webfetch` — `url` is required; `format`, `maxChars`, `offset`, `selector`,
  `textId`, and `timeoutMs` are optional. Also callable from codemode as
  `await tools.webfetch({ url })`.

Details, parameters, and caveats are in each subdirectory's README.

## Extension config

- Subagents: `~/.pi/agent/subagents.json` (concurrency, budgets, model
  allowlist). Agent definitions in `~/.pi/agent/agents/*.md`, project ones in
  `.pi/agents/*.md`.
- Webfetch: `PI_WEBFETCH_ALLOW_PRIVATE=1` to reach a local dev server,
  `PI_WEBFETCH_USER_AGENT` to change the user agent.

## Extension tests

```sh
cd pi-extensions/subagents && npm test
cd pi-extensions/webfetch  && npm test
```

The subagents smoke test (`./tests/smoke-foreground.sh`) hits your configured
model and is not part of `npm test`.

`node_modules/` is gitignored; `package-lock.json` is committed.
