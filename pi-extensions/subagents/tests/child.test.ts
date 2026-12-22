import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
	SessionManager,
	SettingsManager,
	createAgentSession,
} from "@earendil-works/pi-coding-agent";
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

test("core read-only built-ins activate from an explicit child tool allowlist", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-child-tools-"));
	const agentDir = path.join(dir, "agent");
	fs.mkdirSync(agentDir);
	const settingsManager = SettingsManager.create(dir, agentDir, { projectTrusted: false });
	const { session } = await createAgentSession({
		cwd: dir,
		agentDir,
		tools: ["read", "grep", "find", "ls"],
		settingsManager,
		sessionManager: SessionManager.inMemory(dir),
	});
	try {
		for (const tool of ["read", "grep", "find", "ls"]) {
			assert.ok(session.getActiveToolNames().includes(tool), `${tool} should be active`);
		}
	} finally {
		session.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
