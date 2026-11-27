import assert from "node:assert/strict";
import test from "node:test";
import {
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
		spawnAgents: [],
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
