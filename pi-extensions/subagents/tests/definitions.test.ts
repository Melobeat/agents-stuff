import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
	findProjectAgentsDir,
	loadAgentDefinitions,
	resolveAgentPreset,
} from "../definitions.ts";

function tempDirs(): { root: string; user: string; project: string; cleanup: () => void } {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-defs-"));
	const user = path.join(root, "user-agents");
	const project = path.join(root, "project", ".pi", "agents");
	fs.mkdirSync(user, { recursive: true });
	fs.mkdirSync(project, { recursive: true });
	return { root, user, project, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function write(file: string, content: string): void {
	fs.writeFileSync(file, content);
}

test("definitions parse frontmatter, tools, model, thinking, and spawn allowlist", () => {
	const dirs = tempDirs();
	write(
		path.join(dirs.user, "researcher.md"),
		`---
name: researcher
description: Web research with sources
tools: read, grep, find, web_search
access: read
model: opencode/deepseek-v4.1-flash
thinking: low
agents: scout, reviewer
---
You are a researcher. Return a sourced brief.`,
	);
	const loaded = loadAgentDefinitions("/tmp/project", true, {
		userDir: dirs.user,
		projectDir: dirs.project,
	});
	const agent = loaded.agents.get("researcher");
	assert.ok(agent);
	assert.equal(agent.description, "Web research with sources");
	assert.deepEqual(agent.tools, ["read", "grep", "find", "web_search"]);
	assert.equal(agent.access, "read");
	assert.equal(agent.model, "opencode/deepseek-v4.1-flash");
	assert.equal(agent.thinking, "low");
	assert.deepEqual(agent.spawnAgents, ["scout", "reviewer"]);
	assert.match(agent.role, /sourced brief/);
	assert.deepEqual(loaded.warnings, []);
	dirs.cleanup();
});

test("project definitions override user definitions only when trusted", () => {
	const dirs = tempDirs();
	write(path.join(dirs.user, "scout.md"), `---\nname: scout\ndescription: User scout\ntools: read\n---\nUser body.`);
	write(path.join(dirs.project, "scout.md"), `---\nname: scout\ndescription: Project scout\ntools: read\n---\nProject body.`);

	const trusted = loadAgentDefinitions("/tmp/project", true, {
		userDir: dirs.user,
		projectDir: dirs.project,
	});
	assert.equal(trusted.agents.get("scout")?.description, "Project scout");
	assert.equal(trusted.agents.get("scout")?.source, "project");

	const untrusted = loadAgentDefinitions("/tmp/project", false, {
		userDir: dirs.user,
		projectDir: dirs.project,
	});
	assert.equal(untrusted.agents.get("scout")?.description, "User scout");
	assert.equal(untrusted.agents.get("scout")?.source, "user");
	dirs.cleanup();
});

test("invalid definitions are skipped with warnings instead of breaking the directory", () => {
	const dirs = tempDirs();
	write(path.join(dirs.user, "missing-name.md"), `---\ndescription: no name\n---\nBody.`);
	write(path.join(dirs.user, "bad-thinking.md"), `---\nname: bad-thinking\ndescription: x\nthinking: galaxy\n---\nBody.`);
	write(path.join(dirs.user, "good.md"), `---\nname: good\ndescription: works\n---\nBody.`);
	write(path.join(dirs.user, "broken.md"), `---\nname: [unterminated\n---\nBody.`);

	const loaded = loadAgentDefinitions("/tmp/project", false, {
		userDir: dirs.user,
		projectDir: dirs.project,
	});
	assert.ok(loaded.agents.get("good"));
	assert.equal(loaded.agents.get("bad-thinking")?.thinking, undefined);
	assert.ok(loaded.warnings.some((warning) => /missing name/.test(warning)));
	assert.ok(loaded.warnings.some((warning) => /thinking "galaxy"/.test(warning)));
	assert.ok(loaded.warnings.some((warning) => /could not parse frontmatter/.test(warning)));
	dirs.cleanup();
});

test("omitted tools infer write access; explicit read tools infer read", () => {
	const dirs = tempDirs();
	write(path.join(dirs.user, "full.md"), `---\nname: full\ndescription: all tools\n---\nBody.`);
	write(path.join(dirs.user, "reader.md"), `---\nname: reader\ndescription: read tools\ntools: [read, grep]\n---\nBody.`);
	const loaded = loadAgentDefinitions("/tmp/project", false, {
		userDir: dirs.user,
		projectDir: dirs.project,
	});
	assert.equal(loaded.agents.get("full")?.access, "write");
	assert.equal(loaded.agents.get("reader")?.access, "read");
	dirs.cleanup();
});

test("resolveAgentPreset prefers definitions and falls back to built-in templates", () => {
	const dirs = tempDirs();
	write(path.join(dirs.user, "custom.md"), `---\nname: custom\ndescription: Custom\n---\nBody.`);
	const loaded = loadAgentDefinitions("/tmp/project", false, {
		userDir: dirs.user,
		projectDir: dirs.project,
	});
	assert.equal(resolveAgentPreset({ agent: "custom" }, loaded)?.name, "custom");
	assert.equal(resolveAgentPreset({ agent: "scout" })?.name, "scout");
	assert.equal(resolveAgentPreset({ template: "reviewer" })?.name, "reviewer");
	assert.throws(() => resolveAgentPreset({ agent: "scout", template: "reviewer" }), /not both/);
	dirs.cleanup();
});

test("the nearest project agents directory is discovered from a nested cwd", () => {
	const dirs = tempDirs();
	const nested = path.join(dirs.root, "project", "src", "nested");
	fs.mkdirSync(nested, { recursive: true });
	assert.equal(findProjectAgentsDir(nested), dirs.project);
	dirs.cleanup();
});

test("an explicit empty tools list means no tools, while omitted tools means all tools", () => {
	const dirs = tempDirs();
	write(path.join(dirs.user, "empty.md"), `---\nname: empty\ndescription: none\ntools: []\n---\nBody.`);
	write(path.join(dirs.user, "all.md"), `---\nname: all\ndescription: all\n---\nBody.`);
	const loaded = loadAgentDefinitions("/tmp/project", false, {
		userDir: dirs.user,
		projectDir: dirs.project,
	});
	assert.deepEqual(loaded.agents.get("empty")?.tools, []);
	assert.equal(loaded.agents.get("empty")?.access, "read");
	assert.equal(loaded.agents.get("all")?.tools, undefined);
	assert.equal(loaded.agents.get("all")?.access, "write");
	dirs.cleanup();
});

test("a blank tools key behaves like an omitted list, not an empty allowlist", () => {
	const dirs = tempDirs();
	write(path.join(dirs.user, "blank.md"), `---\nname: blank\ndescription: blank\ntools:\n---\nBody.`);
	write(path.join(dirs.user, "bad-entry.md"), `---\nname: bad-entry\ndescription: bad\ntools: ["read", ""]\n---\nBody.`);
	const loaded = loadAgentDefinitions("/tmp/project", false, {
		userDir: dirs.user,
		projectDir: dirs.project,
	});
	assert.equal(loaded.agents.get("blank")?.tools, undefined);
	assert.equal(loaded.agents.get("blank")?.access, "write");
	assert.ok(loaded.warnings.some((warning) => /blank tools entries/.test(warning)));
	dirs.cleanup();
});
