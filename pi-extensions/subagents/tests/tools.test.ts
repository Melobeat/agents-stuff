import assert from "node:assert/strict";
import test from "node:test";
import { CONTROL_ACTIONS, TaskSchema, createControlTool } from "../tools.ts";

test("control actions include explicit resume and result", () => {
	assert.ok(CONTROL_ACTIONS.includes("resume"));
	assert.ok(CONTROL_ACTIONS.includes("result"));
	assert.ok(CONTROL_ACTIONS.includes("send"));
});

test("task schema exposes files evidence", () => {
	const properties = (TaskSchema as { properties?: Record<string, unknown> }).properties ?? {};
	assert.ok(properties.files);
	assert.ok(properties.task);
});

test("nested control schema includes resume and result but not root-only actions", () => {
	const manager = { getConfig: () => ({ maxDepth: 2 }) } as any;
	const root = createControlTool(manager);
	const child = createControlTool(manager, { depth: 1, spawnAllowlist: ["scout"], summary: { id: "x" } } as any);
	const rootActions = (root.parameters as any).properties.action.enum as string[];
	const childActions = (child.parameters as any).properties.action.enum as string[];
	assert.ok(rootActions.includes("answer"));
	assert.ok(rootActions.includes("agents"));
	assert.ok(rootActions.includes("resume"));
	assert.ok(rootActions.includes("result"));
	assert.ok(childActions.includes("resume"));
	assert.ok(childActions.includes("result"));
	assert.ok(!childActions.includes("answer"));
	assert.ok(!childActions.includes("agents"));
});
