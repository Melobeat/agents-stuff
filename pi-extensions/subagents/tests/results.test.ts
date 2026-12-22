import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { ResultStore, type ResultRecordInput } from "../results.ts";
import type { UsageStats } from "../types.ts";

const usage: UsageStats = {
	input: 10,
	output: 5,
	cacheRead: 0,
	cacheWrite: 0,
	cost: 0,
	contextTokens: 15,
	turns: 1,
};

function input(overrides: Partial<ResultRecordInput> = {}): ResultRecordInput {
	return {
		runId: "run-1",
		name: "scout",
		agent: "scout",
		template: "scout",
		status: "completed",
		task: "Map the code",
		context: "Brief",
		output: "report one",
		files: [],
		usage,
		createdAt: 1_000,
		endedAt: 2_000,
		cwd: "/tmp/project",
		depth: 1,
		...overrides,
	};
}

function tempStore(): { dir: string; cleanup: () => void } {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-results-"));
	return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test("result refs allocate uniquely and continue across store restarts", () => {
	const { dir, cleanup } = tempStore();
	const store = new ResultStore(dir);
	const first = store.record(input({ runId: "r1", output: "one" }));
	const second = store.record(input({ runId: "r2", name: "scout", output: "two" }));
	assert.equal(first.ref, "result:scout#1");
	assert.equal(second.ref, "result:scout#2");

	const reopened = new ResultStore(dir);
	const third = reopened.record(input({ runId: "r3", output: "three" }));
	assert.equal(third.ref, "result:scout#3");
	assert.equal(reopened.readByRef("result:scout#1").output, "one");
	assert.equal(reopened.readByRunId("r2").output, "two");
	cleanup();
});

test("pruning removes old payloads but never resets counters", () => {
	const { dir, cleanup } = tempStore();
	const store = new ResultStore(dir);
	store.record(input({ runId: "r1", output: "one" }), 2);
	store.record(input({ runId: "r2", output: "two" }), 2);
	store.record(input({ runId: "r3", output: "three" }), 2);
	assert.throws(() => store.readByRef("result:scout#1"), /not found|pruned/);
	assert.equal(store.readByRef("result:scout#2").output, "two");
	assert.equal(store.readByRef("result:scout#3").output, "three");
	const fourth = store.record(input({ runId: "r4", output: "four" }), 2);
	assert.equal(fourth.ref, "result:scout#4");
	assert.throws(() => store.readByRef("result:scout#2"), /not found|pruned/);
	assert.equal(store.readByRef("result:scout#4").output, "four");
	cleanup();
});

test("resuming the same run keeps earlier refs readable and id lookup resolves the latest", () => {
	const { dir, cleanup } = tempStore();
	const store = new ResultStore(dir);
	const first = store.record(input({ runId: "same", output: "old" }));
	const second = store.record(input({ runId: "same", output: "new" }));
	assert.notEqual(first.ref, second.ref);
	assert.equal(store.readByRef(first.ref).output, "old");
	assert.equal(store.readByRef(second.ref).output, "new");
	assert.equal(store.readByRunId("same").output, "new");
	cleanup();
});

test("missing or unreadable payloads produce clear errors", () => {
	const { dir, cleanup } = tempStore();
	const store = new ResultStore(dir);
	const artifact = store.record(input({ runId: "r1" }));
	fs.rmSync(path.join(dir, "payloads", `${encodeURIComponent(artifact.ref)}.json`));
	assert.throws(() => store.readByRef(artifact.ref), /not found|pruned/);
	assert.throws(() => store.readByRef("result:nope#99"), /not found|pruned/);
	cleanup();
});
