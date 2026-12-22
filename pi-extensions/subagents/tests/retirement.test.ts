import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG } from "../config.ts";
import type { SubagentManager } from "../manager.ts";
import {
	OVERFLOW_MESSAGE_TYPE,
	RETIRED_ENTRY_TYPE,
	RETIRED_MESSAGE_TYPE,
	installRetirementHooks,
} from "../retirement.ts";
import type { Config, Run } from "../types.ts";

function makeRun(id = "abc12345"): Run {
	return {
		summary: {
			id,
			name: "scout",
			role: "",
			task: "task",
			context: "context",
			access: "read",
			tools: ["read"],
			fork: false,
			background: false,
			status: "running",
			createdAt: 1,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
			warnings: [],
			files: [],
			depth: 1,
		},
		preamble: "",
		taskPrompt: "",
		cwd: "/tmp",
		projectTrusted: false,
		parentThinkingLevel: "off",
		scopedModels: [],
		forkMessages: [],
		limits: { maxTurns: 10, maxDurationMs: 10_000 },
		done: false,
		waiters: [],
		slotHeld: false,
		pendingSteers: [],
		depth: 1,
		spawnAllowlist: [],
	};
}

function setup(configOverrides: Partial<Config> = {}) {
	const handlers = new Map<string, Array<(event: any) => Promise<any> | any>>();
	const appended: Array<{ type: string; data: unknown }> = [];
	const messages: Array<{ message: any; options: any }> = [];
	const pi = {
		on(event: string, handler: (event: any) => any) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		appendEntry(type: string, data?: unknown) {
			appended.push({ type, data });
		},
		sendMessage(message: any, options: any) {
			messages.push({ message, options });
		},
	} as unknown as ExtensionAPI;
	const config = { ...DEFAULT_CONFIG, ...configOverrides };
	const manager = {
		getConfig: () => config,
		markRunRetired: (run: Run) => {
			run.retired = true;
			run.summary.retired = true;
		},
	} as unknown as SubagentManager;
	const run = makeRun();
	installRetirementHooks(pi, manager, run);
	const emit = async (event: string, payload: any): Promise<any> => {
		let result: any;
		for (const handler of handlers.get(event) ?? []) {
			const value = await handler(payload);
			if (value !== undefined) result = value;
		}
		return result;
	};
	return { run, appended, messages, emit };
}

const threshold = { type: "session_before_compact", reason: "threshold", willRetry: false };
const overflow = { type: "session_before_compact", reason: "overflow", willRetry: true };

test("threshold compaction is cancelled once with durable retirement guidance", async () => {
	const { run, appended, messages, emit } = setup();
	const result = await emit("session_before_compact", threshold);
	assert.deepEqual(result, { cancel: true });
	assert.equal(run.retired, true);
	assert.equal(run.summary.retired, true);
	assert.equal(appended.length, 1);
	assert.equal(appended[0]?.type, RETIRED_ENTRY_TYPE);
	assert.equal(messages.length, 1);
	assert.equal(messages[0]?.message.customType, RETIRED_MESSAGE_TYPE);
	assert.equal(messages[0]?.options.triggerTurn, false);
	assert.equal(messages[0]?.message.display, false);
	assert.match(messages[0]?.message.content, /handoff/);

	const again = await emit("session_before_compact", threshold);
	assert.deepEqual(again, { cancel: true });
	assert.equal(appended.length, 1);
	assert.equal(messages.length, 1);
});

test("manual compaction is untouched and overflow is allowed with one reminder", async () => {
	const manualRun = setup();
	const manual = await emitWith(manualRun, "session_before_compact", { ...threshold, reason: "manual" });
	assert.equal(manual, undefined);
	assert.equal(Boolean(manualRun.run.retired), false);
	assert.equal(manualRun.appended.length, 0);

	const overflowRun = setup();
	const first = await emitWith(overflowRun, "session_before_compact", overflow);
	assert.ok(first === undefined || first.cancel !== true);
	assert.equal(Boolean(overflowRun.run.retired), false);
	assert.equal(overflowRun.appended.filter((entry) => entry.type === "subagent-context-overflow").length, 1);
	assert.equal(
		overflowRun.messages.filter((entry) => entry.message.customType === OVERFLOW_MESSAGE_TYPE).length,
		1,
	);
	await emitWith(overflowRun, "session_before_compact", overflow);
	assert.equal(overflowRun.appended.filter((entry) => entry.type === "subagent-context-overflow").length, 1);
});

async function emitWith(
	state: ReturnType<typeof setup>,
	event: string,
	payload: any,
): Promise<any> {
	return await state.emit(event, payload);
}

test("the context bridge injects retirement guidance at most once", async () => {
	const { run, emit } = setup();
	await emit("session_before_compact", threshold);
	assert.equal(run.retirementBridgePending, true);
	const first = await emit("context", { messages: [] });
	assert.equal(first.messages.length, 1);
	assert.equal(first.messages[0].customType, RETIRED_MESSAGE_TYPE);
	assert.equal(run.retirementBridgePending, false);
	assert.equal(await emit("context", { messages: [] }), undefined);

	const secondRun = setup();
	await secondRun.emit("session_before_compact", threshold);
	const existing = await secondRun.emit("context", {
		messages: [
			{
				role: "custom",
				customType: RETIRED_MESSAGE_TYPE,
				content: secondRun.run.retirementGuidance,
				display: false,
				details: { runId: secondRun.run.summary.id },
				timestamp: 1,
			},
		],
	});
	assert.equal(existing, undefined);
	assert.equal(secondRun.run.retirementBridgePending, false);
});

test("settling or a failed overflow compaction clears a pending bridge", async () => {
	const settled = setup();
	await settled.emit("session_before_compact", threshold);
	await settled.emit("agent_settled", { type: "agent_settled", aborted: false });
	assert.equal(settled.run.retirementBridgePending, false);
	assert.equal(await settled.emit("context", { messages: [] }), undefined);

	const failed = setup();
	await failed.emit("session_before_compact", threshold);
	await failed.emit("session_compact_failed", {
		type: "session_compact_failed",
		reason: "overflow",
		aborted: false,
		willRetry: false,
		fromExtension: true,
	});
	assert.equal(failed.run.retirementBridgePending, false);
});

test("retired runs block subagent orchestration tools", async () => {
	const { run, emit } = setup();
	await emit("session_before_compact", threshold);
	assert.equal(run.retired, true);
	const blocked = await emit("tool_call", { toolName: "subagent", input: {} });
	assert.equal(blocked?.block, true);
	assert.match(blocked?.reason ?? "", /retired|handoff/);
	const blockedControl = await emit("tool_call", { toolName: "subagent_control", input: {} });
	assert.equal(blockedControl?.block, true);
	assert.equal(await emit("tool_call", { toolName: "read", input: {} }), undefined);
});

test("contextRetirement false restores the old compaction behavior", async () => {
	const { run, appended, messages, emit } = setup({ contextRetirement: false });
	assert.equal(await emit("session_before_compact", threshold), undefined);
	assert.equal(Boolean(run.retired), false);
	assert.equal(appended.length, 0);
	assert.equal(messages.length, 0);
	run.retired = true;
	assert.equal(await emit("tool_call", { toolName: "subagent", input: {} }), undefined);
});
