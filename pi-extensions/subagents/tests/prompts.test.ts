import assert from "node:assert/strict";
import test from "node:test";
import {
	DELEGATION_CONTRACT,
	READ_TOOLS,
	SUBAGENT_POLICY,
	TEMPLATES,
	buildPreamble,
	buildRole,
	buildTaskPrompt,
} from "../prompts.ts";
import type { RunSummary } from "../types.ts";

function summary(overrides: Partial<RunSummary> = {}): RunSummary {
	return {
		id: "abc12345",
		name: "scout",
		template: "scout",
		role: "",
		task: "Map the auth flow",
		context: "Start at src/auth.ts",
		access: "read",
		tools: [...READ_TOOLS],
		fork: false,
		background: false,
		status: "queued",
		createdAt: Date.now(),
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			cost: 0,
			contextTokens: 0,
			turns: 0,
		},
		warnings: [],
		files: [],
		depth: 1,
		...overrides,
	};
}

test("templates expose read-only and write profiles", () => {
	assert.equal(TEMPLATES.scout.access, "read");
	assert.equal(TEMPLATES.reviewer.access, "read");
	assert.equal(TEMPLATES.oracle.access, "read");
	assert.equal(TEMPLATES.worker.access, "write");
	assert.deepEqual(TEMPLATES.scout.tools, READ_TOOLS);
});

test("buildRole combines the template and inline role", () => {
	const role = buildRole(
		{ template: "reviewer", role: "Focus on race conditions.", task: "x", context: "y" },
		TEMPLATES.reviewer,
	);
	assert.match(role, /code reviewer/);
	assert.match(role, /race conditions/);
});

test("buildRole falls back to a generic role", () => {
	const role = buildRole({ task: "x", context: "y" }, undefined);
	assert.match(role, /focused general-purpose subagent/);
});

test("buildPreamble states the subagent contract", () => {
	const text = buildPreamble(summary(), "Do the job.");
	assert.match(text, /<subagent name="scout"( depth="1")?>/);
	assert.match(text, /Do not ask the user questions/);
	assert.match(text, /Do not spawn subagents/);
	assert.match(text, /read-oriented run/);
	assert.match(text, /<role>\nDo the job\.\n<\/role>/);
});

test("buildPreamble marks background and fork runs", () => {
	const text = buildPreamble(summary({ background: true, fork: true }), "Do the job.");
	assert.match(text, /snapshot of your parent's conversation/);
	assert.match(text, /running in the background/);
});

test("buildTaskPrompt keeps task and context separate", () => {
	const text = buildTaskPrompt("Find the bug", "src/a.ts:10");
	assert.match(text, /<task>\nFind the bug\n<\/task>/);
	assert.match(text, /<context>\nsrc\/a\.ts:10\n<\/context>/);
});

test("policy points at the tool, templates, and control surface", () => {
	assert.match(SUBAGENT_POLICY, /`subagent`/);
	assert.match(SUBAGENT_POLICY, /scout/);
	assert.match(SUBAGENT_POLICY, /subagent_control/);
	assert.match(SUBAGENT_POLICY, /Background/);
});

test("templates include lead with a write orchestrator profile", () => {
	assert.equal(TEMPLATES.lead.access, "write");
	assert.equal(TEMPLATES.lead.tools, undefined);
	assert.deepEqual(TEMPLATES.lead.spawnAgents, ["scout", "worker", "reviewer", "oracle"]);
	assert.match(TEMPLATES.lead.role, /orchestrat/i);
});

test("policy and nested preamble share the delegation contract clauses", () => {
	for (const pattern of [
		/One executor per unresolved scope/,
		/stop executing, inspecting, or analyzing it locally/,
		/independent tasks in parallel/,
		/architecture, direction, review, integration, and acceptance/,
		/findings as evidence/,
		/end your turn and rely on delivery/,
		/do not poll/,
		/return format/,
		/fork/i,
		/subagent_control\(\{ action: "agents" \}\)/,
	]) {
		assert.match(DELEGATION_CONTRACT, pattern);
		assert.match(SUBAGENT_POLICY, pattern);
	}
	assert.match(SUBAGENT_POLICY, /resume/);
	assert.match(SUBAGENT_POLICY, /waiting handle/);
	assert.match(SUBAGENT_POLICY, /files/);
	const nested = buildPreamble(summary({ template: "lead", agent: undefined }), "Role.", ["scout", "worker"]);
	assert.ok(nested.includes(DELEGATION_CONTRACT));
	assert.match(nested, /One executor per unresolved scope/);
	assert.match(nested, /resume/);
});

test("prompt builders are deterministic and stable for identical inputs", () => {
	const base = summary();
	assert.equal(buildPreamble(base, "Do it."), buildPreamble({ ...base }, "Do it."));
	assert.equal(buildPreamble(base, "Do it.", ["scout"]), buildPreamble({ ...base }, "Do it.", ["scout"]));
	assert.equal(buildTaskPrompt("Task", "Context"), buildTaskPrompt("Task", "Context"));
	assert.equal(
		buildTaskPrompt("Task", "Context", "<files>\n</files>"),
		buildTaskPrompt("Task", "Context", "<files>\n</files>"),
	);
});
