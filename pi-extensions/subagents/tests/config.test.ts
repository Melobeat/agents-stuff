import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { DEFAULT_CONFIG, loadConfigWithWarnings } from "../config.ts";

function readConfig(contents: string | undefined): {
	config: ReturnType<typeof loadConfigWithWarnings>["config"];
	warnings: string[];
	cleanup: () => void;
} {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-config-"));
	const file = path.join(dir, "subagents.json");
	if (contents !== undefined) fs.writeFileSync(file, contents);
	const { config, warnings } = loadConfigWithWarnings(file);
	return { config, warnings, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test("a missing config file yields defaults without warnings", () => {
	const { config, warnings, cleanup } = readConfig(undefined);
	assert.deepEqual(config, DEFAULT_CONFIG);
	assert.deepEqual(warnings, []);
	cleanup();
});

test("the default step budget leaves room for review-sized work", () => {
	assert.equal(DEFAULT_CONFIG.maxTurns, 80);
});

test("a fractional concurrency value is raised to one instead of stalling the queue", () => {
	const { config, warnings, cleanup } = readConfig(JSON.stringify({ maxConcurrent: 0.5 }));
	assert.equal(config.maxConcurrent, 1);
	assert.match(warnings[0] ?? "", /maxConcurrent 0\.5/);
	cleanup();
});

test("values outside the supported range are clamped with a warning", () => {
	const { config, warnings, cleanup } = readConfig(
		JSON.stringify({ maxTurns: 10_000, maxDurationMs: 10, retainedSessions: 0 }),
	);
	assert.equal(config.maxTurns, 500);
	assert.equal(config.maxDurationMs, 1_000);
	assert.equal(config.retainedSessions, 1);
	assert.equal(warnings.length, 3);
	for (const warning of warnings) assert.match(warning, /^subagents\.json: /);
	cleanup();
});

test("non-numeric and malformed values fall back with a warning", () => {
	const badType = readConfig(JSON.stringify({ maxTurns: "80" }));
	assert.equal(badType.config.maxTurns, DEFAULT_CONFIG.maxTurns);
	assert.match(badType.warnings[0] ?? "", /must be a number/);
	badType.cleanup();

	const badJson = readConfig("{ not json");
	assert.deepEqual(badJson.config, DEFAULT_CONFIG);
	assert.match(badJson.warnings[0] ?? "", /could not be parsed/);
	badJson.cleanup();

	const badShape = readConfig("[]");
	assert.deepEqual(badShape.config, DEFAULT_CONFIG);
	assert.match(badShape.warnings[0] ?? "", /JSON object/);
	badShape.cleanup();
});

test("unknown keys are reported instead of silently ignored", () => {
	const { config, warnings, cleanup } = readConfig(JSON.stringify({ maxTurn: 40 }));
	assert.equal(config.maxTurns, DEFAULT_CONFIG.maxTurns);
	assert.match(warnings[0] ?? "", /unknown key "maxTurn"/);
	cleanup();
});

test("new nesting, stall, startup, and combined-output fields have safe defaults", () => {
	assert.equal(DEFAULT_CONFIG.maxDepth, 2);
	assert.equal(DEFAULT_CONFIG.stallAfterMs, 120_000);
	assert.equal(DEFAULT_CONFIG.questionTimeoutMs, 600_000);
	assert.equal(DEFAULT_CONFIG.startupTimeoutMs, 30_000);
	assert.equal(DEFAULT_CONFIG.maxCombinedChars, 120_000);
	assert.deepEqual(DEFAULT_CONFIG.allowedModels, []);
	assert.equal(DEFAULT_CONFIG.contextRetirement, true);
	assert.equal(DEFAULT_CONFIG.retainedResults, 100);
});

test("contextRetirement parses booleans with type warnings", () => {
	const off = readConfig(JSON.stringify({ contextRetirement: false }));
	assert.equal(off.config.contextRetirement, false);
	assert.deepEqual(off.warnings, []);
	off.cleanup();
	const bad = readConfig(JSON.stringify({ contextRetirement: "yes" }));
	assert.equal(bad.config.contextRetirement, true);
	assert.match(bad.warnings[0] ?? "", /must be a boolean/);
	bad.cleanup();
});

test("retainedResults is clamped with warnings", () => {
	const high = readConfig(JSON.stringify({ retainedResults: 5000 }));
	assert.equal(high.config.retainedResults, 1000);
	assert.match(high.warnings[0] ?? "", /retainedResults 5000/);
	high.cleanup();
	const low = readConfig(JSON.stringify({ retainedResults: 0 }));
	assert.equal(low.config.retainedResults, 1);
	low.cleanup();
});

test("allowedModels accepts an array of strings and ignores bad entries", () => {
	const good = readConfig(JSON.stringify({ allowedModels: ["opencode/deepseek-v4.1-flash", "anthropic/*"] }));
	assert.deepEqual(good.config.allowedModels, ["opencode/deepseek-v4.1-flash", "anthropic/*"]);
	assert.deepEqual(good.warnings, []);
	good.cleanup();

	const bad = readConfig(JSON.stringify({ allowedModels: "all" }));
	assert.deepEqual(bad.config.allowedModels, []);
	assert.match(bad.warnings[0] ?? "", /allowedModels must be an array/);
	bad.cleanup();

	const mixed = readConfig(JSON.stringify({ allowedModels: ["ok", 42] }));
	assert.deepEqual(mixed.config.allowedModels, ["ok"]);
	assert.match(mixed.warnings[0] ?? "", /non-string entries/);
	mixed.cleanup();
});

test("new numeric config values are clamped with warnings", () => {
	const { config, warnings, cleanup } = readConfig(
		JSON.stringify({ maxDepth: 10, stallAfterMs: 1, startupTimeoutMs: 10_000_000, maxCombinedChars: 1 }),
	);
	assert.equal(config.maxDepth, 4);
	assert.equal(config.stallAfterMs, 10_000);
	assert.equal(config.startupTimeoutMs, 300_000);
	assert.equal(config.maxCombinedChars, 1_000);
	assert.equal(warnings.length, 4);
	cleanup();
});
