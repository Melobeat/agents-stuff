import assert from "node:assert/strict";
import test from "node:test";
import { createChildSettings, findMissingChildTools, needsMcp } from "../child.ts";
import type { Run } from "../types.ts";

test("child settings inherit the parent's project-trust decision", () => {
	const base = { cwd: process.cwd(), projectTrusted: false } as Run;
	assert.equal(createChildSettings(base).isProjectTrusted(), false);
	assert.equal(createChildSettings({ ...base, projectTrusted: true }).isProjectTrusted(), true);
});

test("MCP servers load only when the child can reach MCP tools", () => {
	assert.equal(needsMcp(["read", "bash"]), false);
	assert.equal(needsMcp(["read", "grep", "find", "ls"]), false);
	assert.equal(needsMcp(["read", "codemode"]), true);
	assert.equal(needsMcp(["read", "tool_search"]), true);
	assert.equal(needsMcp(["read", "mcp__brave_search__search"]), true);
});

test("missing-tool warnings ignore asynchronously connected MCP tools", () => {
	const active = new Set(["read", "codemode"]);
	assert.deepEqual(
		findMissingChildTools(["read", "codemode", "tool_search", "mcp__server__tool"], active),
		["tool_search"],
	);
	assert.deepEqual(findMissingChildTools(["mcp__server__tool"], active), []);
});
