# agents-stuff

Local [pi](https://github.com/earendil-works/pi) extensions and skills: isolated
child agents, a web page reader, and search over your own session history.

| Path | Extension |
|---|---|
| [`pi-extensions/subagents/`](pi-extensions/subagents/README.md) | `subagent` / `subagent_control` tools: run isolated child agents foreground or in the background, from inline roles or reusable markdown definitions. |
| [`pi-extensions/webfetch/`](pi-extensions/webfetch/README.md) | `webfetch` tool: read a URL as clean markdown, text, or raw HTML, with chunking, a two-layer cache, and an SSRF guard. |

## Skills

| Path | Skill |
|---|---|
| [`skills/pi-sessions/`](skills/pi-sessions/SKILL.md) | Search and traverse past pi session history: find sessions by topic/project/date, outline a transcript, read a bounded message range, and get the resume or fork command. |
| [`skills/grill-me/`](skills/grill-me/SKILL.md) | Interview the user about a plan, design, or idea until it is settled. |
| [`skills/skill-authoring/`](skills/skill-authoring/SKILL.md) | Create, audit, and improve Agent Skills, with validation and trigger-check scripts. |
| [`skills/ui-mockup/`](skills/ui-mockup/SKILL.md) | Create and compare browser mockups for software UI decisions and related interface visuals. |

## Install

Pi loads extensions from `~/.pi/agent/extensions/`. Link the directories from
the repo root so edits here take effect in pi:

```sh
ln -s "$PWD/pi-extensions/subagents" ~/.pi/agent/extensions/subagents
ln -s "$PWD/pi-extensions/webfetch"  ~/.pi/agent/extensions/webfetch
```

Pi discovers personal skills in `~/.pi/agent/skills/` and `~/.agents/skills/`. Link
the skill folders the same way:

```sh
mkdir -p ~/.pi/agent/skills ~/.agents/skills
ln -s "$PWD/skills/pi-sessions" ~/.pi/agent/skills/pi-sessions
ln -s "$PWD/skills/grill-me" ~/.agents/skills/grill-me
ln -s "$PWD/skills/skill-authoring" ~/.agents/skills/skill-authoring
ln -s "$PWD/skills/ui-mockup" ~/.agents/skills/ui-mockup
```

Then restart pi or run `/reload`. `webfetch` needs its dependencies:

```sh
cd pi-extensions/webfetch && npm install
```

Requires pi and Node with native TypeScript type stripping (Node 24+ is known
to work; tests use `node --test`).

## Usage

- `subagent` — spawn one or more tasks; each carries a role (or `agent` name),
  a task, and a required `context` brief. `subagent_control` lists, waits,
  steers, cancels, answers questions, and lists available definitions.
- `webfetch` — `url` is required; `format`, `maxChars`, `offset`, `selector`,
  `textId`, and `timeoutMs` are optional. Also callable from codemode as
  `await tools.webfetch({ url })`.

Details, parameters, and caveats are in each subdirectory's README.

## Config

- Subagents: `~/.pi/agent/subagents.json` (concurrency, budgets, model
  allowlist). Agent definitions in `~/.pi/agent/agents/*.md`, project ones in
  `.pi/agents/*.md`.
- Webfetch: `PI_WEBFETCH_ALLOW_PRIVATE=1` to reach a local dev server,
  `PI_WEBFETCH_USER_AGENT` to change the user agent.

## Tests

```sh
cd pi-extensions/subagents && npm test
cd pi-extensions/webfetch  && npm test
```

The subagents smoke test (`./tests/smoke-foreground.sh`) hits your configured
model and is not part of `npm test`.

`node_modules/` is gitignored; `package-lock.json` is committed.
