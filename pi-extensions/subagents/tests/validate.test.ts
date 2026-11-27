import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_CONFIG } from "../config.ts";
import { TEMPLATES } from "../prompts.ts";
import { SpecError, checkForkCap, isWriter, resolveLimits, resolveTools, validateSpec } from "../validate.ts";

const parentTools = ["read", "grep", "find", "ls", "bash", "edit", "write", "subagent", "subagent_control"];

test("validateSpec requires a role or template", () => {
	assert.throws(() => validateSpec({ task: "x", context: "y" }), SpecError);
});

test("validateSpec requires a task and context", () => {
	assert.throws(() => validateSpec({ role: "r", task: "", context: "y" }), SpecError);
	assert.throws(() => validateSpec({ role: "r", task: "x", context: "  " }), SpecError);
});

test("agent wins when both agent and template are set", () => {
	const preset = validateSpec({ agent: "scout", template: "reviewer", task: "x", context: "y" });
	assert.equal(preset?.name, "scout");
});

test("blank agent and model overrides are treated as omitted", () => {
	const spec = { agent: "", model: "  ", task: "x", context: "y", template: "scout" as const };
	assert.doesNotThrow(() => validateSpec(spec));
	assert.equal(spec.agent, undefined);
	assert.equal(spec.model, undefined);
});

test("scout defaults to read tools available in the parent", () => {
	const result = resolveTools({ template: "scout", task: "x", context: "y" }, TEMPLATES.scout, parentTools);
	assert.equal(result.access, "read");
	assert.deepEqual(result.tools, ["read", "grep", "find", "ls"]);
});

test("explicit tools replace the preset", () => {
	const result = resolveTools(
		{ template: "scout", task: "x", context: "y", tools: ["read", "bash"] },
		TEMPLATES.scout,
		parentTools,
	);
	assert.deepEqual(result.tools, ["read", "bash"]);
});

test("unknown and orchestration tools are rejected", () => {
	assert.throws(
		() => resolveTools({ role: "r", task: "x", context: "y", tools: ["nope"] }, undefined, parentTools),
		SpecError,
	);
	assert.throws(
		() => resolveTools({ role: "r", task: "x", context: "y", tools: ["subagent"] }, undefined, parentTools),
		SpecError,
	);
});

test("the unknown-tool error lists the active tools", () => {
	assert.throws(
		() => resolveTools({ role: "r", task: "x", context: "y", tools: ["nope"] }, undefined, parentTools),
		/Active: .*read.*Omit tools to inherit them\./,
	);
});

test("read access cannot include edit or write", () => {
	assert.throws(
		() =>
			resolveTools(
				{ role: "r", task: "x", context: "y", access: "read", tools: ["read", "edit"] },
				undefined,
				parentTools,
			),
		SpecError,
	);
});

test("background writes are rejected", () => {
	assert.throws(
		() =>
			resolveTools(
				{ role: "r", task: "x", context: "y", access: "write", background: true },
				undefined,
				parentTools,
			),
		SpecError,
	);
	assert.throws(
		() =>
			resolveTools(
				{ role: "r", task: "x", context: "y", access: "read", background: true, tools: ["read", "write"] },
				undefined,
				parentTools,
			),
		SpecError,
	);
});

test("background bash is allowed when explicit", () => {
	const result = resolveTools(
		{ role: "r", task: "x", context: "y", access: "read", background: true, tools: ["read", "bash"] },
		undefined,
		parentTools,
	);
	assert.deepEqual(result.tools, ["read", "bash"]);
});

test("fork cap rejects oversized context with guidance", () => {
	assert.throws(() => checkForkCap(100_001, 100_000), /above the limit/);
	assert.doesNotThrow(() => checkForkCap(100_000, 100_000));
});

test("run limits default to the config and accept per-task overrides", () => {
	assert.deepEqual(resolveLimits({}, DEFAULT_CONFIG), {
		maxTurns: DEFAULT_CONFIG.maxTurns,
		maxDurationMs: DEFAULT_CONFIG.maxDurationMs,
	});
	assert.deepEqual(resolveLimits({ maxTurns: 500, maxDurationMs: 1_000 }, DEFAULT_CONFIG), {
		maxTurns: 500,
		maxDurationMs: 1_000,
	});
});

test("run limit overrides are validated instead of silently clamped", () => {
	for (const maxTurns of [0, 501, 2.5]) {
		assert.throws(() => resolveLimits({ maxTurns }, DEFAULT_CONFIG), SpecError);
	}
	for (const maxDurationMs of [999, 7_200_001, 1.5]) {
		assert.throws(() => resolveLimits({ maxDurationMs }, DEFAULT_CONFIG), SpecError);
	}
	assert.throws(() => resolveLimits({ maxTurns: 501 }, DEFAULT_CONFIG), /between 1 and 500/);
});

test("bash and powershell participate in the writer lock", () => {
	const run = (access: "read" | "write", tools: string[]) =>
		({ summary: { access, tools } }) as Parameters<typeof isWriter>[0];
	assert.equal(isWriter(run("read", ["read", "bash"])), true);
	assert.equal(isWriter(run("read", ["read", "powershell"])), true);
	assert.equal(isWriter(run("write", ["read"])), true);
	assert.equal(isWriter(run("read", ["read", "grep"])), false);
});

test("an explicit empty preset tool list produces no tools", () => {
	const readPreset = { ...TEMPLATES.scout, tools: [] as string[] };
	assert.deepEqual(resolveTools({ role: "r", task: "x", context: "y" }, readPreset, parentTools), {
		access: "read",
		tools: [],
	});
	const allPreset = { ...TEMPLATES.worker, tools: undefined };
	assert.deepEqual(resolveTools({ role: "r", task: "x", context: "y" }, allPreset, parentTools).tools, [
		"read",
		"grep",
		"find",
		"ls",
		"bash",
		"edit",
		"write",
	]);
});
