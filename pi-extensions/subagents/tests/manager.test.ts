import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import type { AgentSession, AgentSessionEvent, ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import { SubagentManager } from "../manager.ts";
import type { ResultStore } from "../results.ts";
import type { Config, Run, TaskSpec } from "../types.ts";

// Keep runtime discovery deterministic even if the user has global agents.
process.env.PI_CODING_AGENT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-agentdir-"));

const usage: Usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const config: Config = {
	maxConcurrent: 2,
	maxTasksPerCall: 8,
	maxTurns: 30,
	maxDurationMs: 60_000,
	forkMaxTokens: 100_000,
	retainedSessions: 20,
	maxOutputChars: 10_000,
	maxCompletionChars: 2_000,
	maxCombinedChars: 20_000,
	maxDepth: 2,
	stallAfterMs: 120_000,
	questionTimeoutMs: 600_000,
	startupTimeoutMs: 30_000,
	allowedModels: [],
	contextRetirement: true,
	retainedResults: 100,
};

function assistant(text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		usage,
		stopReason,
		timestamp: Date.now(),
	};
}

class FakeSession {
	readonly messages: Array<Record<string, unknown>> = [];
	readonly promptCalls: Array<{ text: string; options: unknown }> = [];
	readonly steerCalls: Array<{ message: string; options: unknown }> = [];
	readonly customMessages: unknown[] = [];
	assistantText = "done";
	lastText = "";
	contextUsage: { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
	model: { contextWindow: number } | undefined;
	/** When true, the child finishes without emitting any assistant message. */
	silent = false;
	stopReason: AssistantMessage["stopReason"] = "stop";
	errorMessage: string | undefined;
	failCustomSend = false;
	private listeners = new Set<(event: AgentSessionEvent) => void>();
	private gate: Promise<void> | undefined;
	private releaseGate: (() => void) | undefined;
	private aborted = false;
	private readonly onStart: () => void;
	private readonly onEnd: () => void;

	constructor(run: Run, onStart: () => void, onEnd: () => void) {
		this.onStart = onStart;
		this.onEnd = onEnd;
		this.hold();
	}

	hold(): void {
		this.gate = new Promise((resolve) => {
			this.releaseGate = resolve;
		});
	}

	release(): void {
		this.releaseGate?.();
		this.releaseGate = undefined;
		this.gate = undefined;
	}

	subscribe(listener: (event: AgentSessionEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	async prompt(text: string, options?: unknown): Promise<void> {
		this.promptCalls.push({ text, options });
		this.onStart();
		try {
			await this.gate;
			if (this.aborted) return;
			if (this.silent) return;
			// Simulate auto-compaction shrinking the projected message array below the
			// pre-run index that the old result detection used.
			this.messages.length = 0;
			const message = { ...assistant(this.assistantText, this.stopReason), errorMessage: this.errorMessage };
			this.lastText = this.assistantText;
			this.emit({ type: "message_end", message });
			this.emit({ type: "turn_end", message, toolResults: [] });
		} finally {
			this.onEnd();
		}
	}

	emitTurnEnd(): void {
		this.emit({ type: "turn_end", message: assistant("step"), toolResults: [] });
	}

	emitEvent(event: AgentSessionEvent): void {
		this.emit(event);
	}

	getContextUsage(): { tokens: number | null; contextWindow: number; percent: number | null } | undefined {
		return this.contextUsage;
	}

	async waitForIdle(): Promise<void> {}

	async abort(): Promise<void> {
		this.aborted = true;
		this.release();
	}

	async sendUserMessage(message: string, options?: unknown): Promise<void> {
		this.steerCalls.push({ message, options });
	}

	async sendCustomMessage(...args: unknown[]): Promise<void> {
		if (this.failCustomSend) throw new Error("custom send failed");
		this.customMessages.push(args);
	}

	getActiveToolNames(): string[] {
		return ["read", "grep", "find", "ls"];
	}

	getLastAssistantText(): string | undefined {
		return this.lastText;
	}

	dispose(): void {
		this.listeners.clear();
	}

	private emit(event: AgentSessionEvent): void {
		for (const listener of this.listeners) listener(event);
	}
}

class Harness {
	readonly sessions = new Map<string, FakeSession>();
	readonly sent: unknown[] = [];
	readonly pi: ExtensionAPI;
	active = 0;
	maxActive = 0;
	failSend = false;

	constructor() {
		this.pi = {
			getActiveTools: () => ["read", "grep", "find", "ls", "bash"],
			sendMessage: async (...args: unknown[]) => {
				if (this.failSend) throw new Error("send failed");
				this.sent.push(args);
			},
		} as unknown as ExtensionAPI;
	}

	create = async (run: Run): Promise<AgentSession> => {
		const session = new FakeSession(
			run,
			() => {
				this.active += 1;
				this.maxActive = Math.max(this.maxActive, this.active);
			},
			() => {
				this.active -= 1;
			},
		);
		this.sessions.set(run.summary.name, session);
		return session as unknown as AgentSession;
	};

	releaseAll(): void {
		for (const session of this.sessions.values()) session.release();
	}
}

function ctx(overrides: Record<string, unknown> = {}): ExtensionToolContext {
	return {
		cwd: "/tmp/subagent-test",
		sessionManager: {
			getSessionId: () => "test-session",
			buildSessionProjection: () => ({ messages: [] }),
		},
		getContextUsage: () => undefined,
		getSystemPrompt: () => "",
		model: undefined,
		thinkingLevel: "off",
		scopedModels: [],
		isProjectTrusted: () => true,
		...overrides,
	} as unknown as ExtensionToolContext;
}

function task(name: string, overrides: Partial<TaskSpec> = {}): TaskSpec {
	return {
		name,
		template: "scout",
		task: "Do the task",
		context: "A self-contained brief.",
		...overrides,
	};
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for condition");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

function managerFor(
	harness: Harness,
	overrides: Partial<Config> = {},
	create: (run: Run) => Promise<AgentSession> = harness.create,
	resultStore?: ResultStore | string,
): SubagentManager {
	return new SubagentManager(harness.pi, { ...config, ...overrides }, create, resultStore);
}

test("spawn respects maxConcurrent and queues excess tasks", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { maxConcurrent: 2 });
	const spawned = manager.spawn(ctx(), { tasks: [task("a"), task("b"), task("c")] }, undefined, undefined);

	await waitFor(() => harness.active === 2);
	assert.equal(harness.maxActive, 2);

	harness.releaseAll();
	await waitFor(() => harness.sessions.size === 3);
	harness.releaseAll();
	await spawned;

	assert.equal(harness.maxActive, 2);
	assert.deepEqual(
		manager
			.listRuns()
			.map((run) => run.summary.status)
			.sort(),
		["completed", "completed", "completed"],
	);
	manager.dispose();
});

test("cancel queued run before it starts", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { maxConcurrent: 1 });
	const spawned = manager.spawn(ctx(), { tasks: [task("a"), task("b")] }, undefined, undefined);

	await waitFor(() => harness.active === 1);
	const queued = manager.listRuns().find((run) => run.summary.name === "b");
	assert.ok(queued);
	await manager.control(ctx(), { action: "cancel", id: queued.summary.id }, undefined);

	harness.releaseAll();
	await spawned;

	assert.equal(queued.summary.status, "cancelled");
	assert.equal(manager.listRuns().find((run) => run.summary.name === "a")?.summary.status, "completed");
	manager.dispose();
});

test("cancel while running aborts the live session", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { maxConcurrent: 1 });
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);

	await waitFor(() => harness.active === 1);
	const run = manager.listRuns()[0]!;
	await manager.cancelRun(run.summary.id);
	await spawned;

	assert.equal(run.summary.status, "cancelled");
	manager.dispose();
});

test("parent abort propagates to the child", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const controller = new AbortController();
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, controller.signal, undefined);

	await waitFor(() => harness.active === 1);
	controller.abort();
	await spawned;

	assert.equal(manager.listRuns()[0]?.summary.status, "aborted");
	manager.dispose();
});

test("background completion notifies the parent and wait collects the result", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	await manager.spawn(ctx(), { tasks: [task("a", { background: true })] }, undefined, undefined);

	await waitFor(() => harness.sessions.has("a"));
	harness.releaseAll();
	await waitFor(() => harness.sent.length > 0);

	const run = manager.listRuns()[0]!;
	assert.equal(run.summary.status, "completed");
	assert.equal(run.summary.output, "done");
	const waited = await manager.control(ctx(), { action: "wait", id: run.summary.id }, undefined);
	assert.equal(waited.details.runs[0]?.status, "completed");
	manager.dispose();
});

test("wait collects a background run without waking the parent again", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	await manager.spawn(ctx(), { tasks: [task("a", { background: true })] }, undefined, undefined);

	await waitFor(() => harness.sessions.has("a"));
	harness.releaseAll();
	const run = manager.listRuns()[0]!;
	const waited = await manager.control(ctx(), { action: "wait", id: run.summary.id }, undefined);
	assert.equal(waited.details.runs[0]?.status, "completed");
	await new Promise((resolve) => setTimeout(resolve, 400));
	assert.equal(harness.sent.length, 0);
	manager.dispose();
});

test("resuming a completed background run does not notify the parent again", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	await manager.spawn(ctx(), { tasks: [task("a", { background: true })] }, undefined, undefined);

	await waitFor(() => harness.sessions.has("a"));
	harness.releaseAll();
	await waitFor(() => harness.sent.length > 0);
	const sentBefore = harness.sent.length;

	const session = harness.sessions.get("a")!;
	const run = manager.listRuns()[0]!;
	session.assistantText = "resumed";
	session.hold();
	const resumed = manager.control(
		ctx(),
		{ action: "resume", id: run.summary.id, message: "one more" },
		undefined,
	);
	await waitFor(() => session.promptCalls.length === 2);
	harness.releaseAll();
	const result = await resumed;
	assert.equal(result.details.isError, false);
	assert.equal(run.summary.output, "resumed");

	await new Promise((resolve) => setTimeout(resolve, 400));
	assert.equal(harness.sent.length, sentBefore);
	manager.dispose();
});

test("resume waits for the run, disables prompt expansion, and reports completion", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);

	await waitFor(() => harness.active === 1);
	harness.releaseAll();
	await spawned;

	const session = harness.sessions.get("a")!;
	const run = manager.listRuns()[0]!;
	session.assistantText = "resumed";
	const resumed = manager.control(
		ctx(),
		{ action: "resume", id: run.summary.id, message: "/not-an-extension-command" },
		undefined,
	);

	await waitFor(() => session.promptCalls.length === 2);
	assert.deepEqual(session.promptCalls[1]?.options, { expandPromptTemplates: false });
	harness.releaseAll();
	const result = await resumed;

	assert.equal(result.details.isError, false);
	assert.equal(run.summary.status, "completed");
	assert.equal(run.summary.output, "resumed");
	assert.match(result.content[0]?.type === "text" ? result.content[0].text : "", /completed/);
	manager.dispose();
});

test("a second send during resume is rejected instead of steering", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);

	await waitFor(() => harness.active === 1);
	harness.releaseAll();
	await spawned;

	const session = harness.sessions.get("a")!;
	const run = manager.listRuns()[0]!;
	const first = manager.control(
		ctx(),
		{ action: "resume", id: run.summary.id, message: "first" },
		undefined,
	);
	const second = await manager.control(
		ctx(),
		{ action: "send", id: run.summary.id, message: "second" },
		undefined,
	);
	assert.equal(second.details.isError, true);
	assert.equal(session.steerCalls.length, 0);

	await waitFor(() => session.promptCalls.length === 2);
	harness.releaseAll();
	const result = await first;
	assert.equal(result.details.isError, false);
	manager.dispose();
});

test("TUI resume reports completion like a background run", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);

	await waitFor(() => harness.active === 1);
	harness.releaseAll();
	await spawned;

	const session = harness.sessions.get("a")!;
	const run = manager.listRuns()[0]!;
	session.assistantText = "again";
	const resumed = manager.sendMessage(run.summary.id, "another turn");
	await waitFor(() => session.promptCalls.length === 2);
	harness.releaseAll();
	const text = await resumed;
	assert.match(text, /completed/);

	await waitFor(() => harness.sent.length > 0);
	manager.dispose();
});

test("steering disables prompt expansion and uses deliverAs steer", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);

	await waitFor(() => harness.active === 1);
	const run = manager.listRuns()[0]!;
	const sent = await manager.control(
		ctx(),
		{ action: "send", id: run.summary.id, message: "/also-not-a-command" },
		undefined,
	);
	assert.equal(sent.details.isError, false);

	const session = harness.sessions.get("a")!;
	assert.deepEqual(session.steerCalls[0]?.options, {
		deliverAs: "steer",
		expandPromptTemplates: false,
	});

	await manager.cancelRun(run.summary.id);
	await spawned;
	manager.dispose();
});

test("a shrinking message array after compaction does not fail the run", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);

	await waitFor(() => harness.active === 1);
	const session = harness.sessions.get("a")!;
	session.messages.push({ role: "user", content: "task", timestamp: Date.now() });
	session.assistantText = "survived compaction";
	harness.releaseAll();
	await spawned;

	const run = manager.listRuns()[0]!;
	assert.equal(run.summary.status, "completed");
	assert.equal(run.summary.output, "survived compaction");
	manager.dispose();
});

test("hitting the step limit reports limit, not timeout, and does not duplicate warnings", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { maxTurns: 1 });
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);

	await waitFor(() => harness.active === 1);
	const session = harness.sessions.get("a")!;
	session.emitTurnEnd();
	// A real child can emit one more turn boundary while the abort settles.
	session.emitTurnEnd();
	await spawned;

	const run = manager.listRuns()[0]!;
	assert.equal(run.summary.status, "limit");
	assert.match(run.summary.error ?? "", /step limit/);
	assert.deepEqual(run.summary.warnings, []);
	manager.dispose();
});

test("the soft limit asks the child to wrap up once before the hard stop", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { maxTurns: 5 });
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);

	await waitFor(() => harness.active === 1);
	const session = harness.sessions.get("a")!;
	for (let turn = 1; turn <= 3; turn += 1) session.emitTurnEnd();
	assert.equal(session.steerCalls.length, 0);

	session.emitTurnEnd();
	assert.equal(session.steerCalls.length, 1);
	assert.deepEqual(session.steerCalls[0]?.options, {
		deliverAs: "steer",
		expandPromptTemplates: false,
	});
	assert.match(session.steerCalls[0]?.message ?? "", /final report/);

	session.emitTurnEnd();
	session.emitTurnEnd();
	await spawned;

	const run = manager.listRuns()[0]!;
	assert.equal(run.summary.status, "limit");
	assert.equal(session.steerCalls.length, 1);
	manager.dispose();
});

test("a per-task maxTurns override replaces the configured budget", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { maxTurns: 100 });
	const spawned = manager.spawn(
		ctx(),
		{ tasks: [task("a", { maxTurns: 2 })] },
		undefined,
		undefined,
	);

	await waitFor(() => harness.active === 1);
	const run = manager.listRuns()[0]!;
	assert.equal(run.limits.maxTurns, 2);
	assert.equal(run.limits.maxDurationMs, config.maxDurationMs);

	const session = harness.sessions.get("a")!;
	session.emitTurnEnd();
	session.emitTurnEnd();
	await spawned;

	assert.equal(run.summary.status, "limit");
	manager.dispose();
});

test("a fork child that never replies does not return the parent's text", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const spawned = manager.spawn(ctx(), { tasks: [task("a", { fork: true })] }, undefined, undefined);

	await waitFor(() => harness.active === 1);
	const session = harness.sessions.get("a")!;
	// The child session holds the parent transcript; this is what
	// getLastAssistantText() would find if the child never replied.
	session.lastText = "PARENT ANSWER THAT MUST NOT LEAK";
	session.silent = true;
	harness.releaseAll();
	const result = await spawned;

	const run = manager.listRuns()[0]!;
	assert.equal(run.summary.status, "failed");
	assert.equal(run.summary.output, "");
	const text = result.content[0]?.type === "text" ? result.content[0].text : "";
	assert.doesNotMatch(text, /PARENT ANSWER THAT MUST NOT LEAK/);
	assert.match(text, /no assistant response/);
	manager.dispose();
});

test("an invalid per-task limit fails the task with a clear message", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const result = await manager.spawn(
		ctx(),
		{ tasks: [task("a", { maxTurns: 10_000 })] },
		undefined,
		undefined,
	);

	assert.equal(result.details.isError, true);
	assert.equal(result.details.runs[0]?.status, "failed");
	assert.match(result.details.runs[0]?.error ?? "", /between 1 and 30/);
	manager.dispose();
});

test("failed builds are trimmed by retainedSessions", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { maxTasksPerCall: 25, retainedSessions: 2 });
	const tasks = Array.from({ length: 25 }, (_, index) =>
		task(`invalid-${index}`, { maxTurns: 10_000 }),
	);
	const result = await manager.spawn(ctx(), { tasks }, undefined, undefined);

	assert.equal(result.details.isError, true);
	assert.equal(result.details.runs.length, 25);
	assert.ok(manager.listRuns().length <= 2);
	assert.ok((manager as any).runs.size <= 2);
	manager.dispose();
});

test("startup is capped and releases the slot instead of holding it forever", async () => {
	const harness = new Harness();
	const never = new Promise<AgentSession>(() => {});
	const manager = managerFor(harness, { startupTimeoutMs: 20 }, () => never);
	const result = await manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);

	assert.equal(result.details.runs[0]?.status, "timeout");
	assert.match(result.details.runs[0]?.error ?? "", /startup timed out/);
	assert.equal((manager as any).active.size, 0);
	manager.dispose();
});

test("aborting during startup releases the slot and reports aborted", async () => {
	const harness = new Harness();
	const never = new Promise<AgentSession>(() => {});
	const manager = managerFor(harness, { startupTimeoutMs: 60_000 }, () => never);
	const controller = new AbortController();
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, controller.signal, undefined);

	await waitFor(() => (manager as any).active.size === 1);
	controller.abort();
	const result = await spawned;

	assert.equal(result.details.runs[0]?.status, "aborted");
	assert.equal((manager as any).active.size, 0);
	manager.dispose();
});

test("a child question pauses the run and an answer resumes it", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);

	await waitFor(() => harness.active === 1);
	const run = manager.listRuns()[0]!;
	const question = manager.askParent(run, "Which API should I use?", undefined);

	await waitFor(() => run.summary.status === "waiting");
	assert.equal(run.summary.question, "Which API should I use?");
	await waitFor(() => harness.sent.length > 0);
	assert.match(String((harness.sent[0] as any[])[0]?.content ?? ""), /Which API should I use/);

	const answered = await manager.control(
		ctx(),
		{ action: "answer", id: run.summary.id, message: "Use the v2 API." },
		undefined,
	);
	assert.equal(answered.details.isError, false);
	assert.equal(await question, "Use the v2 API.");
	assert.equal(run.summary.status, "running");

	harness.releaseAll();
	await spawned;
	await waitFor(() => run.done);
	manager.dispose();
});

test("send to a waiting child answers the pending question", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);

	await waitFor(() => harness.active === 1);
	const run = manager.listRuns()[0]!;
	const question = manager.askParent(run, "Which branch?", undefined);
	await waitFor(() => run.summary.status === "waiting");

	const sent = await manager.control(
		ctx(),
		{ action: "send", id: run.summary.id, message: "Use main." },
		undefined,
	);
	assert.equal(sent.details.isError, false);
	assert.match(sent.content[0]?.type === "text" ? sent.content[0].text : "", /Answered/);
	assert.equal(await question, "Use main.");

	harness.releaseAll();
	await spawned;
	await waitFor(() => run.done);
	manager.dispose();
});

test("an unanswered question times out and the run can finish", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { questionTimeoutMs: 20 });
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);

	await waitFor(() => harness.active === 1);
	const run = manager.listRuns()[0]!;
	const question = manager.askParent(run, "Anybody there?", undefined);
	const handle = await spawned;
	assert.equal(handle.details.runs[0]?.status, "waiting");
	await assert.rejects(question, /timed out/);
	harness.releaseAll();
	await waitFor(() => run.summary.status === "completed");
	assert.equal(run.summary.status, "completed");
	assert.equal(run.waitingWaiters?.length ?? 0, 0);
	manager.dispose();
});

test("stall detection marks a quiet active run and clears on activity", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { stallAfterMs: 10 });
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);

	await waitFor(() => harness.active === 1);
	const run = manager.listRuns()[0]!;
	run.lastEventAt = Date.now() - 1_000;
	(manager as any).checkStalls();
	assert.equal(run.summary.stalled, true);
	assert.match(run.summary.lastActivity ?? "", /stalled/);

	harness.sessions.get("a")!.emitTurnEnd();
	assert.equal(run.summary.stalled, false);

	harness.releaseAll();
	await spawned;
	manager.dispose();
});

test("a nested spawn is limited to the definition's spawn allowlist and depth", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const root = manager.spawn(ctx(), { tasks: [task("worker", { template: "worker" })] }, undefined, undefined);
	await waitFor(() => harness.active === 1);
	const parent = manager.listRuns()[0]!;
	assert.deepEqual(parent.spawnAllowlist, ["scout", "reviewer"]);

	const nested = manager.spawn(
		ctx(),
		{ tasks: [task("scout-child", { agent: "scout", template: undefined })] },
		undefined,
		undefined,
		parent,
	);
	await waitFor(() => harness.sessions.has("scout-child"));

	const rejected = await manager.spawn(
		ctx(),
		{ tasks: [task("oracle-child", { agent: "oracle", template: undefined })] },
		undefined,
		undefined,
		parent,
	);
	assert.equal(rejected.details.isError, true);
	assert.match(rejected.content[0]?.type === "text" ? rejected.content[0].text : "", /may spawn only/);

	harness.releaseAll();
	const result = await nested;
	assert.equal(result.details.isError, false);
	const child = manager.listRuns().find((run) => run.summary.name === "scout-child");
	assert.ok(child);
	assert.equal(child.summary.depth, 2);
	assert.equal(child.summary.parentRunId, parent.summary.id);

	await root;
	manager.dispose();
});

test("a nested foreground run borrows its ancestor's slot when none is free", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { maxConcurrent: 1 });
	const root = manager.spawn(ctx(), { tasks: [task("worker", { template: "worker" })] }, undefined, undefined);
	await waitFor(() => harness.active === 1);
	const parent = manager.listRuns()[0]!;
	const nested = manager.spawn(
		ctx(),
		{ tasks: [task("nested-scout", { agent: "scout", template: undefined })] },
		undefined,
		undefined,
		parent,
	);
	await waitFor(() => harness.sessions.has("nested-scout"));
	const child = manager.listRuns().find((run) => run.summary.name === "nested-scout")!;
	assert.equal(child.summary.status, "running");
	assert.equal(child.slotBorrowedFrom, parent.summary.id);

	harness.sessions.get("nested-scout")!.release();
	const result = await nested;
	assert.equal(result.details.isError, false);
	assert.equal(child.summary.status, "completed");

	harness.releaseAll();
	await root;
	manager.dispose();
});

test("writers waiting on the lock do not occupy concurrency slots", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { maxConcurrent: 2 });
	const spawned = manager.spawn(
		ctx(),
		{
			tasks: [
				task("w1", { template: "worker" }),
				task("w2", { template: "worker" }),
				task("w3", { template: "worker" }),
				task("w4", { template: "worker" }),
				task("scout-reader"),
			],
		},
		undefined,
		undefined,
	);
	await waitFor(() => harness.sessions.has("w1") && harness.sessions.has("scout-reader"));
	const byName = (name: string) => manager.listRuns().find((run) => run.summary.name === name)!;
	assert.equal(byName("w1").summary.status, "running");
	assert.equal(byName("scout-reader").summary.status, "running");
	assert.equal(harness.sessions.has("w2"), false);

	for (const name of ["w1", "scout-reader", "w2", "w3", "w4"]) {
		await waitFor(() => harness.sessions.has(name));
		harness.sessions.get(name)!.release();
	}
	await spawned;
	assert.ok(manager.listRuns().every((run) => run.summary.status === "completed"));
	manager.dispose();
});

test("a nested scout starts while another writer waits for the lock", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { maxConcurrent: 2 });
	const root = manager.spawn(
		ctx(),
		{ tasks: [task("w1", { template: "worker" }), task("w2", { template: "worker" })] },
		undefined,
		undefined,
	);
	await waitFor(() => harness.sessions.has("w1"));
	await waitFor(() => manager.listRuns().length === 2);
	// w2 is waiting for the writer lock and must not hold the second slot.
	assert.equal(harness.sessions.has("w2"), false);

	const parent = manager.listRuns().find((run) => run.summary.name === "w1")!;
	const nested = manager.spawn(
		ctx(),
		{ tasks: [task("nested-scout", { agent: "scout", template: undefined })] },
		undefined,
		undefined,
		parent,
	);
	await waitFor(() => harness.sessions.has("nested-scout"));
	assert.equal(
		manager.listRuns().find((run) => run.summary.name === "nested-scout")?.summary.status,
		"running",
	);

	harness.sessions.get("nested-scout")!.release();
	await nested;
	harness.sessions.get("w1")!.release();
	await waitFor(() => harness.sessions.has("w2"));
	harness.sessions.get("w2")!.release();
	await root;
	manager.dispose();
});

test("maxDepth disables nested spawns", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { maxDepth: 1 });
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);
	await waitFor(() => harness.active === 1);
	const run = manager.listRuns()[0]!;
	const result = await manager.spawn(
		ctx(),
		{ tasks: [task("nested", { role: "helper" })] },
		undefined,
		undefined,
		run,
	);
	assert.equal(result.details.isError, true);
	assert.match(result.content[0]?.type === "text" ? result.content[0].text : "", /maxDepth/);
	harness.releaseAll();
	await spawned;
	manager.dispose();
});

test("a failed background notification stays queued and can be retried", async () => {
	const harness = new Harness();
	harness.failSend = true;
	const manager = managerFor(harness);
	await manager.spawn(ctx(), { tasks: [task("a", { background: true })] }, undefined, undefined);
	await waitFor(() => harness.sessions.has("a"));
	harness.releaseAll();
	await waitFor(() => (manager as any).pendingCompletions.size === 1);

	harness.failSend = false;
	await (manager as any).flushPendingCompletions();
	assert.ok(harness.sent.length > 0);
	assert.equal((manager as any).pendingCompletions.size, 0);
	manager.dispose();
});

test("the combined output cap does not silently drop later parallel reports", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { maxOutputChars: 100, maxCombinedChars: 1_200, maxConcurrent: 3 });
	const spawned = manager.spawn(
		ctx(),
		{ tasks: [task("a"), task("b"), task("c")] },
		undefined,
		undefined,
	);
	await waitFor(() => harness.active === 3);
	for (const session of harness.sessions.values()) session.assistantText = "x".repeat(500);
	harness.releaseAll();
	const result = await spawned;
	const text = result.content[0]?.type === "text" ? result.content[0].text : "";
	for (const name of ["a", "b", "c"]) assert.ok(text.includes(`${name} [`));
	assert.match(text, /Subagent output truncated/);
	manager.dispose();
});

test("a failed resume preserves the previous fork report", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const spawned = manager.spawn(ctx(), { tasks: [task("a", { fork: true })] }, undefined, undefined);
	await waitFor(() => harness.active === 1);
	const session = harness.sessions.get("a")!;
	session.assistantText = "first report";
	harness.releaseAll();
	await spawned;
	const run = manager.listRuns()[0]!;
	assert.equal(run.summary.output, "first report");

	session.hold();
	session.assistantText = "Let me check...";
	session.stopReason = "error";
	session.errorMessage = "provider failed";
	const resumed = manager.control(
		ctx(),
		{ action: "resume", id: run.summary.id, message: "try again" },
		undefined,
	);
	await waitFor(() => session.promptCalls.length === 2);
	harness.releaseAll();
	await resumed;
	assert.equal(run.summary.status, "failed");
	assert.match(run.summary.error ?? "", /provider failed/);
	assert.equal(run.summary.output, "first report");
	manager.dispose();
});

test("an agent definition supplies tools, model, thinking, and nesting", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-manager-defs-"));
	const agentsDir = path.join(root, ".pi", "agents");
	fs.mkdirSync(agentsDir, { recursive: true });
	fs.writeFileSync(
		path.join(agentsDir, "low.md"),
		`---\nname: low\ndescription: Cheap scout\ntools: read\nmodel: opencode/deepseek-flash\nthinking: low\nagents: scout\n---\nRead only.`,
	);
	const model = { provider: "opencode", id: "deepseek-flash" } as any;
	const context = ctx({
		cwd: root,
		modelRegistry: {
			find: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
			getAll: () => [model],
			hasConfiguredAuth: () => true,
		},
	});
	const spawned = manager.spawn(
		context,
		{ tasks: [{ name: "low", agent: "low", template: undefined, task: "Map it", context: "Brief" }] },
		undefined,
		undefined,
	);
	await waitFor(() => harness.active === 1);
	const run = manager.listRuns()[0]!;
	assert.equal(run.summary.model, "opencode/deepseek-flash");
	assert.equal(run.summary.thinking, "low");
	assert.deepEqual(run.summary.tools, ["read"]);
	assert.deepEqual(run.spawnAllowlist, ["scout"]);
	harness.releaseAll();
	await spawned;
	manager.dispose();
	fs.rmSync(root, { recursive: true, force: true });
});

test("definition warnings appear once per spawn call", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-warnings-"));
	const agentsDir = path.join(root, ".pi", "agents");
	fs.mkdirSync(agentsDir, { recursive: true });
	fs.writeFileSync(
		path.join(agentsDir, "warned.md"),
		`---\nname: warned\ndescription: Warned scout\ntools: read\nsurprise: value\n---\nRead only.`,
	);
	const spawned = manager.spawn(
		ctx({ cwd: root }),
		{
			tasks: [
				task("warn-a", { agent: "warned", template: undefined }),
				task("warn-b", { agent: "warned", template: undefined }),
			],
		},
		undefined,
		undefined,
	);
	await waitFor(() => harness.active === 2);
	harness.releaseAll();
	const result = await spawned;
	const text = result.content[0]?.type === "text" ? result.content[0].text : "";
	const matches = text.match(/unknown key "surprise" ignored/g) ?? [];
	assert.equal(matches.length, 1);
	manager.dispose();
	fs.rmSync(root, { recursive: true, force: true });
});

test("nested background completion notifies the immediate parent child", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const root = manager.spawn(ctx(), { tasks: [task("worker", { template: "worker" })] }, undefined, undefined);
	await waitFor(() => harness.active === 1);
	const parent = manager.listRuns()[0]!;
	const nested = manager.spawn(
		ctx(),
		{ tasks: [task("bg-scout", { agent: "scout", template: undefined, background: true })] },
		undefined,
		undefined,
		parent,
	);
	await waitFor(() => harness.sessions.has("bg-scout"));
	harness.sessions.get("bg-scout")!.release();
	await nested;
	await waitFor(() => harness.sessions.get("worker")!.customMessages.length > 0);
	assert.match(String((harness.sessions.get("worker")!.customMessages[0] as any[])[0]?.customType), /subagent-complete/);

	harness.releaseAll();
	await root;
	manager.dispose();
});

test("a child control tool cannot answer questions", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const root = manager.spawn(ctx(), { tasks: [task("worker", { template: "worker" })] }, undefined, undefined);
	await waitFor(() => harness.active === 1);
	const parent = manager.listRuns()[0]!;

	await assert.rejects(
		manager.control(
			ctx(),
			{ action: "answer", id: parent.summary.id, message: "nope" },
			undefined,
			parent,
		),
		/Only the root/,
	);

	harness.releaseAll();
	await root;
	manager.dispose();
});

test("a nested writer reuses its ancestor's write lock instead of deadlocking", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { maxDurationMs: 2_000 });
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-writer-"));
	const agentsDir = path.join(root, ".pi", "agents");
	fs.mkdirSync(agentsDir, { recursive: true });
	fs.writeFileSync(
		path.join(agentsDir, "writer-parent.md"),
		`---\nname: writer-parent\ndescription: Parent writer\ntools: read, bash\naccess: write\nagents: writer-child\n---\nDelegate one child.`,
	);
	fs.writeFileSync(
		path.join(agentsDir, "writer-child.md"),
		`---\nname: writer-child\ndescription: Child writer\ntools: read, bash\naccess: write\n---\nDo the work.`,
	);
	const context = ctx({ cwd: root });
	const rootSpawn = manager.spawn(
		context,
		{ tasks: [{ name: "writer-parent", agent: "writer-parent", task: "Delegate", context: "Brief" }] },
		undefined,
		undefined,
	);
	await waitFor(() => harness.sessions.has("writer-parent"));
	const parent = manager.listRuns()[0]!;
	const nested = manager.spawn(
		context,
		{ tasks: [{ name: "writer-child", agent: "writer-child", task: "Write", context: "Brief" }] },
		undefined,
		undefined,
		parent,
	);
	await waitFor(() => harness.sessions.has("writer-child"));
	assert.equal(manager.listRuns().find((run) => run.summary.name === "writer-child")?.summary.status, "running");
	harness.releaseAll();
	const [rootResult, nestedResult] = await Promise.all([rootSpawn, nested]);
	assert.equal(rootResult.details.isError, false);
	assert.equal(nestedResult.details.isError, false);
	manager.dispose();
	fs.rmSync(root, { recursive: true, force: true });
});

test("cancelling a writer blocked on the lock releases its slot", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { maxConcurrent: 2 });
	const w1 = manager.spawn(ctx(), { tasks: [task("w1", { template: "worker" })] }, undefined, undefined);
	const w2 = manager.spawn(ctx(), { tasks: [task("w2", { template: "worker" })] }, undefined, undefined);
	await waitFor(() => harness.sessions.has("w1"));
	await waitFor(() => manager.listRuns().length === 2);
	const second = manager.listRuns().find((run) => run.summary.name === "w2")!;
	await manager.control(ctx(), { action: "cancel", id: second.summary.id }, undefined);
	assert.equal(second.summary.status, "cancelled");

	const reader = manager.spawn(ctx(), { tasks: [task("r1", { template: "scout" })] }, undefined, undefined);
	await waitFor(() => harness.sessions.has("r1"));
	harness.releaseAll();
	await Promise.all([w1, w2, reader]);
	manager.dispose();
});

test("a failed nested completion falls back to the root and stays queued", async () => {
	const harness = new Harness();
	harness.failSend = true;
	const manager = managerFor(harness);
	const root = manager.spawn(ctx(), { tasks: [task("worker", { template: "worker" })] }, undefined, undefined);
	await waitFor(() => harness.active === 1);
	const parent = manager.listRuns()[0]!;
	harness.sessions.get("worker")!.failCustomSend = true;
	const nested = manager.spawn(
		ctx(),
		{ tasks: [task("bg", { agent: "scout", template: undefined, background: true })] },
		undefined,
		undefined,
		parent,
	);
	await waitFor(() => harness.sessions.has("bg"));
	harness.sessions.get("bg")!.release();
	await nested;
	await waitFor(() => (manager as any).pendingCompletions.size === 1);

	harness.sessions.get("worker")!.failCustomSend = false;
	harness.failSend = false;
	await (manager as any).flushPendingCompletions();
	assert.ok(harness.sessions.get("worker")!.customMessages.length > 0);
	assert.equal((manager as any).pendingCompletions.size, 0);

	harness.releaseAll();
	await root;
	manager.dispose();
});

test("scoped models are copied into the child run for nested overrides", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const model = { provider: "opencode", id: "deepseek-flash" } as any;
	const context = ctx({
		scopedModels: [{ model }],
		modelRegistry: {
			find: () => model,
			getAll: () => [model],
			hasConfiguredAuth: () => true,
		},
	});
	const spawned = manager.spawn(context, { tasks: [task("a")] }, undefined, undefined);
	await waitFor(() => harness.active === 1);
	assert.deepEqual(manager.listRuns()[0]?.scopedModels, [{ model }]);
	harness.releaseAll();
	await spawned;
	manager.dispose();
});

test("a parent abort settles a queued run instead of leaving it stuck", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { maxConcurrent: 1 });
	const controller = new AbortController();
	const spawned = manager.spawn(
		ctx(),
		{ tasks: [task("a"), task("b")] },
		controller.signal,
		undefined,
	);
	await waitFor(() => harness.active === 1);
	controller.abort();
	const result = await spawned;
	assert.deepEqual(
		result.details.runs.map((run) => run.status).sort(),
		["aborted", "aborted"],
	);
	assert.equal((manager as any).active.size, 0);
	manager.dispose();
});

test("a parent abort releases a writer waiting on the lock", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { maxConcurrent: 2 });
	const controller = new AbortController();
	const spawned = manager.spawn(
		ctx(),
		{ tasks: [task("w1", { template: "worker" }), task("w2", { template: "worker" })] },
		controller.signal,
		undefined,
	);
	await waitFor(() => harness.sessions.has("w1"));
	await waitFor(() => manager.listRuns().length === 2);
	controller.abort();
	await spawned;
	const second = manager.listRuns().find((run) => run.summary.name === "w2")!;
	assert.equal(second.summary.status, "aborted");
	assert.equal((manager as any).active.size, 0);
	manager.dispose();
});

test("cancelling a middle writer does not let the next writer start early", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { maxConcurrent: 3 });
	const w1 = manager.spawn(ctx(), { tasks: [task("w1", { template: "worker" })] }, undefined, undefined);
	const w2 = manager.spawn(ctx(), { tasks: [task("w2", { template: "worker" })] }, undefined, undefined);
	const w3 = manager.spawn(ctx(), { tasks: [task("w3", { template: "worker" })] }, undefined, undefined);
	await waitFor(() => harness.sessions.has("w1"));
	await waitFor(() => manager.listRuns().length === 3);
	const second = manager.listRuns().find((run) => run.summary.name === "w2")!;
	await manager.control(ctx(), { action: "cancel", id: second.summary.id }, undefined);
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.equal(harness.sessions.has("w3"), false, "w3 must wait for w1 to release the lock");

	harness.sessions.get("w1")!.release();
	await waitFor(() => harness.sessions.has("w3"));
	harness.releaseAll();
	await Promise.all([w1, w2, w3]);
	manager.dispose();
});

test("two nested foreground writer siblings are serialized", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { maxConcurrent: 4 });
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-siblings-"));
	const agentsDir = path.join(root, ".pi", "agents");
	fs.mkdirSync(agentsDir, { recursive: true });
	fs.writeFileSync(
		path.join(agentsDir, "writer-parent.md"),
		`---\nname: writer-parent\ndescription: Parent\ntools: read, bash\naccess: write\nagents: writer-child\n---\nDelegate.`,
	);
	fs.writeFileSync(
		path.join(agentsDir, "writer-child.md"),
		`---\nname: writer-child\ndescription: Child\ntools: read, bash\naccess: write\n---\nWork.`,
	);
	const context = ctx({ cwd: root });
	const parentSpawn = manager.spawn(
		context,
		{ tasks: [{ name: "parent", agent: "writer-parent", task: "Delegate", context: "Brief" }] },
		undefined,
		undefined,
	);
	await waitFor(() => harness.sessions.has("parent"));
	const parent = manager.listRuns()[0]!;
	const nested = manager.spawn(
		context,
		{
			tasks: [
				{ name: "child-a", agent: "writer-child", task: "A", context: "Brief" },
				{ name: "child-b", agent: "writer-child", task: "B", context: "Brief" },
			],
		},
		undefined,
		undefined,
		parent,
	);
	await waitFor(() => harness.sessions.has("child-a") || harness.sessions.has("child-b"));
	assert.equal(harness.sessions.size, 2, "only one nested writer may run at a time");
	harness.releaseAll();
	await waitFor(() => harness.sessions.has("child-a") && harness.sessions.has("child-b"));
	harness.releaseAll();
	await Promise.all([parentSpawn, nested]);
	manager.dispose();
	fs.rmSync(root, { recursive: true, force: true });
});

test("answering a stale question notification is idempotent", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);
	await waitFor(() => harness.active === 1);
	const run = manager.listRuns()[0]!;
	const question = manager.askParent(run, "Value?", undefined);
	await waitFor(() => run.summary.status === "waiting");
	await manager.control(ctx(), { action: "answer", id: run.summary.id, message: "A" }, undefined);
	assert.equal(await question, "A");
	const stale = await manager.control(
		ctx(),
		{ action: "answer", id: run.summary.id, message: "A" },
		undefined,
	);
	assert.equal(stale.details.isError, false);
	assert.match(stale.content[0]?.type === "text" ? stale.content[0].text : "", /already answered/);
	harness.releaseAll();
	await spawned;
	manager.dispose();
});

test("a small combined budget still gives every parallel report some body", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, {
		maxOutputChars: 5_000,
		maxCombinedChars: 1_000,
		maxConcurrent: 8,
		maxTasksPerCall: 8,
	});
	const names = ["a", "b", "c", "d", "e", "f", "g", "h"];
	const spawned = manager.spawn(
		ctx(),
		{ tasks: names.map((name) => task(name)) },
		undefined,
		undefined,
	);
	await waitFor(() => harness.active === 8);
	for (const session of harness.sessions.values()) session.assistantText = "z".repeat(500);
	harness.releaseAll();
	const result = await spawned;
	const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		for (const name of names) assert.ok(text.includes(`${name} [`));
	assert.match(text, /z{5}/);
	manager.dispose();
});

test("subagent_control agents lists built-in templates and loaded definitions", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-list-"));
	const agentsDir = path.join(root, ".pi", "agents");
	fs.mkdirSync(agentsDir, { recursive: true });
	fs.writeFileSync(
		path.join(agentsDir, "listed.md"),
		`---\nname: listed\ndescription: Listed agent\ntools: read\n---\nBody.`,
	);
	const result = await manager.control(ctx({ cwd: root }), { action: "agents" }, undefined);
	const text = result.content[0]?.type === "text" ? result.content[0].text : "";
	assert.ok(text.includes("scout (template)"));
	assert.ok(text.includes("lead (template)"));
	assert.ok(text.includes("listed (project)"));
	assert.match(text, /Listed agent/);
	assert.equal(result.details.action, "agents");
	manager.dispose();
	fs.rmSync(root, { recursive: true, force: true });
});

// --- Phase 1: safety and correctness fixes ---

test("successful resume with an empty response does not resurrect the old output", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);
	await waitFor(() => harness.active === 1);
	const session = harness.sessions.get("a")!;
	harness.releaseAll();
	await spawned;
	const run = manager.listRuns()[0]!;
	assert.equal(run.summary.output, "done");

	session.assistantText = "";
	session.hold();
	const resumed = manager.control(
		ctx(),
		{ action: "resume", id: run.summary.id, message: "say nothing" },
		undefined,
	);
	await waitFor(() => session.promptCalls.length === 2);
	harness.releaseAll();
	const result = await resumed;
	assert.equal(result.details.isError, false);
	assert.equal(run.summary.status, "completed");
	assert.equal(run.summary.output, "");
	manager.dispose();
});

test("turns accumulate across resumed prompts while per-prompt budgets reset", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { maxTurns: 2 });
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);
	await waitFor(() => harness.active === 1);
	const session = harness.sessions.get("a")!;
	harness.releaseAll();
	await spawned;
	const run = manager.listRuns()[0]!;
	assert.equal(run.summary.usage.turns, 1);

	for (let attempt = 2; attempt <= 3; attempt += 1) {
		session.assistantText = `report ${attempt}`;
		session.hold();
		const resumed = manager.control(
			ctx(),
			{ action: "resume", id: run.summary.id, message: `prompt ${attempt}` },
			undefined,
		);
		await waitFor(() => session.promptCalls.length === attempt);
		harness.releaseAll();
		const result = await resumed;
		assert.equal(result.details.isError, false);
		assert.equal(run.summary.usage.turns, attempt);
	}
	manager.dispose();
});

test("repeated length stops record the warning once per run", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);
	await waitFor(() => harness.active === 1);
	const session = harness.sessions.get("a")!;
	session.stopReason = "length";
	harness.releaseAll();
	await spawned;
	const run = manager.listRuns()[0]!;
	assert.equal(run.summary.warnings.filter((warning) => /output limit/.test(warning)).length, 1);

	session.hold();
	session.stopReason = "length";
	const resumed = manager.control(
		ctx(),
		{ action: "resume", id: run.summary.id, message: "again" },
		undefined,
	);
	await waitFor(() => session.promptCalls.length === 2);
	harness.releaseAll();
	await resumed;
	assert.equal(run.summary.warnings.filter((warning) => /output limit/.test(warning)).length, 1);
	manager.dispose();
});

test("spawn, control, and completion output include bounded files, usage, and result lines", async () => {
	const harness = new Harness();
	const resultDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-meta-results-"));
	const manager = managerFor(
		harness,
		{ maxCombinedChars: 5_000, maxCompletionChars: 500 },
		harness.create,
		resultDir,
	);
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);
	await waitFor(() => harness.active === 1);
	const session = harness.sessions.get("a")!;
	session.emitEvent({
		type: "tool_execution_start",
		toolName: "edit",
		args: { file_path: "src/a.ts", oldText: "", newText: "" },
	} as any);
	session.assistantText = "y".repeat(2000);
	harness.releaseAll();
	const result = await spawned;
	const text = result.content[0]?.type === "text" ? result.content[0].text : "";
	assert.match(text, /Files: src\/a\.ts/);
	assert.match(text, /Usage: .*1 turn/);
	assert.match(text, /Result: result:a#1/);
	assert.ok(text.length <= 5_000, `spawn output was ${text.length} chars`);

	const run = manager.listRuns()[0]!;
	const waited = await manager.control(ctx(), { action: "wait", id: run.summary.id }, undefined);
	const waitedText = waited.content[0]?.type === "text" ? waited.content[0].text : "";
	assert.match(waitedText, /Files: src\/a\.ts/);
	assert.match(waitedText, /Result: result:a#1/);
	assert.match(waitedText, /1 turn/);
	assert.ok(waitedText.length <= 5_000, `control output was ${waitedText.length} chars`);

	const bg = manager.spawn(ctx(), { tasks: [task("b", { background: true })] }, undefined, undefined);
	await bg;
	await waitFor(() => harness.sessions.has("b"));
	const bgSession = harness.sessions.get("b")!;
	bgSession.emitEvent({
		type: "tool_execution_start",
		toolName: "edit",
		args: { file_path: "src/b.ts", oldText: "", newText: "" },
	} as any);
	bgSession.assistantText = "z".repeat(2000);
	bgSession.release();
	await waitFor(() =>
		harness.sent.some((entry: any) => entry[0]?.customType === "subagent-complete"),
	);
	const completion = (harness.sent.find((entry: any) => entry[0]?.customType === "subagent-complete") as any)[0];
	assert.match(completion.content, /Files: src\/b\.ts/);
	assert.match(completion.content, /Usage: /);
	assert.match(completion.content, /Result: result:b#1/);
	assert.ok(completion.content.length <= 500, `completion was ${completion.content.length} chars`);
	manager.dispose();
	fs.rmSync(resultDir, { recursive: true, force: true });
});

test("root wait without id ignores active grandchildren; explicit id waits on them", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const rootSpawn = manager.spawn(ctx(), { tasks: [task("worker", { template: "worker" })] }, undefined, undefined);
	await waitFor(() => harness.sessions.has("worker"));
	const parent = manager.listRuns()[0]!;
	const nestedSpawn = manager.spawn(
		ctx(),
		{ tasks: [task("bg-scout", { agent: "scout", template: undefined, background: true })] },
		undefined,
		undefined,
		parent,
	);
	await nestedSpawn;
	await waitFor(() => harness.sessions.has("bg-scout"));
	const child = manager.listRuns().find((run) => run.summary.name === "bg-scout")!;
	assert.equal(child.summary.depth, 2);
	assert.equal(child.summary.parentName, "worker");

	// Complete the parent normally while its background grandchild is still active.
	harness.sessions.get("worker")!.release();
	await rootSpawn;
	assert.equal(parent.summary.status, "completed");
	assert.equal(child.summary.status, "running");

	const noId = await manager.control(ctx(), { action: "wait" }, undefined);
	const noIdText = noId.content[0]?.type === "text" ? noId.content[0].text : "";
	assert.match(noIdText, /No active subagents/);
	assert.equal(noId.details.runs.length, 0);

	const explicit = manager.control(ctx(), { action: "wait", id: child.summary.id }, undefined);
	harness.sessions.get("bg-scout")!.release();
	const waited = await explicit;
	assert.equal(waited.details.runs[0]?.status, "completed");
	const listed = await manager.control(ctx(), { action: "list" }, undefined);
	const listedText = listed.content[0]?.type === "text" ? listed.content[0].text : "";
	assert.match(listedText, /bg-scout.*depth 2.*parent worker/);
	manager.dispose();
});

test("a per-task override above the configured budget is rejected", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { maxTurns: 5 });
	const result = await manager.spawn(
		ctx(),
		{ tasks: [task("a", { maxTurns: 6 })] },
		undefined,
		undefined,
	);
	assert.equal(result.details.isError, true);
	assert.equal(result.details.runs[0]?.status, "failed");
	assert.match(result.details.runs[0]?.error ?? "", /configured budget/);
	manager.dispose();
});

test("uncollected background runs stay pinned above retainedSessions and evict once collected", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { retainedSessions: 1, maxConcurrent: 2 });
	await manager.spawn(
		ctx(),
		{ tasks: [task("a", { background: true }), task("b", { background: true })] },
		undefined,
		undefined,
	);
	await waitFor(() => harness.sessions.has("a") && harness.sessions.has("b"));
	harness.releaseAll();
	await waitFor(() =>
		manager.listRuns().length === 2 &&
		manager.listRuns().every((run) => run.summary.status === "completed"),
	);
	await (manager as any).flushPendingCompletions();
	assert.equal((manager as any).pendingCompletions.size, 0);
	assert.equal((manager as any).runs.size, 2, "pinned uncollected runs may exceed the cap");

	const a = manager.listRuns().find((run) => run.summary.name === "a")!;
	const b = manager.listRuns().find((run) => run.summary.name === "b")!;
	const waitedA = await manager.control(ctx(), { action: "wait", id: a.summary.id }, undefined);
	assert.equal(waitedA.details.runs[0]?.status, "completed");
	assert.equal(manager.getRun(a.summary.id), undefined, "collected run is evicted");
	assert.ok(manager.getRun(b.summary.id), "uncollected run stays addressable");
	const waitedB = await manager.control(ctx(), { action: "wait", id: b.summary.id }, undefined);
	assert.equal(waitedB.details.runs[0]?.status, "completed");
	manager.dispose();
});

test("cancelling a worker cascades to a nested background scout without duplicate notifications", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const rootSpawn = manager.spawn(ctx(), { tasks: [task("worker", { template: "worker" })] }, undefined, undefined);
	await waitFor(() => harness.sessions.has("worker"));
	const parent = manager.listRuns()[0]!;
	await manager.spawn(
		ctx(),
		{ tasks: [task("bg-scout", { agent: "scout", template: undefined, background: true })] },
		undefined,
		undefined,
		parent,
	);
	await waitFor(() => harness.sessions.has("bg-scout"));
	const child = manager.listRuns().find((run) => run.summary.name === "bg-scout")!;

	await manager.control(ctx(), { action: "cancel", id: parent.summary.id }, undefined);
	await rootSpawn;
	await waitFor(() => child.summary.status === "cancelled");
	assert.equal(parent.summary.status, "cancelled");
	await new Promise((resolve) => setTimeout(resolve, 400));
	assert.equal(
		harness.sent.filter(([message]: any) => message?.customType === "subagent-complete").length,
		0,
	);
	manager.dispose();
});

test("normal parent completion lets a nested background child report to root", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const rootSpawn = manager.spawn(ctx(), { tasks: [task("worker", { template: "worker" })] }, undefined, undefined);
	await waitFor(() => harness.sessions.has("worker"));
	const parent = manager.listRuns()[0]!;
	await manager.spawn(
		ctx(),
		{ tasks: [task("bg-scout", { agent: "scout", template: undefined, background: true })] },
		undefined,
		undefined,
		parent,
	);
	await waitFor(() => harness.sessions.has("bg-scout"));
	const child = manager.listRuns().find((run) => run.summary.name === "bg-scout")!;
	harness.sessions.get("worker")!.release();
	await rootSpawn;
	assert.equal(parent.summary.status, "completed");
	assert.equal(child.summary.status, "running");

	harness.sessions.get("bg-scout")!.release();
	await waitFor(() =>
		harness.sent.some((entry: any) => entry[0]?.customType === "subagent-complete"),
	);
	const completion = (harness.sent.find((entry: any) => entry[0]?.customType === "subagent-complete") as any)[0];
	assert.match(completion.content, /bg-scout/);
	manager.dispose();
});

test("timeout and limit cascade stop to nested descendants", async () => {
	const timeoutHarness = new Harness();
	const timeoutManager = managerFor(timeoutHarness, { maxDurationMs: 1_000 });
	const timeoutSpawn = timeoutManager.spawn(
		ctx(),
		{ tasks: [task("worker", { template: "worker" })] },
		undefined,
		undefined,
	);
	await waitFor(() => timeoutHarness.sessions.has("worker"));
	const timeoutParent = timeoutManager.listRuns()[0]!;
	await timeoutManager.spawn(
		ctx(),
		{ tasks: [task("bg-scout", { agent: "scout", template: undefined, background: true })] },
		undefined,
		undefined,
		timeoutParent,
	);
	await waitFor(() => timeoutHarness.sessions.has("bg-scout"));
	const timeoutChild = timeoutManager.listRuns().find((run) => run.summary.name === "bg-scout")!;
	await timeoutSpawn;
	await waitFor(() => timeoutChild.summary.status === "timeout");
	assert.equal(timeoutParent.summary.status, "timeout");
	timeoutManager.dispose();

	const limitHarness = new Harness();
	const limitManager = managerFor(limitHarness, { maxTurns: 1 });
	const limitSpawn = limitManager.spawn(
		ctx(),
		{ tasks: [task("worker", { template: "worker" })] },
		undefined,
		undefined,
	);
	await waitFor(() => limitHarness.sessions.has("worker"));
	const limitParent = limitManager.listRuns()[0]!;
	await limitManager.spawn(
		ctx(),
		{ tasks: [task("bg-scout", { agent: "scout", template: undefined, background: true })] },
		undefined,
		undefined,
		limitParent,
	);
	await waitFor(() => limitHarness.sessions.has("bg-scout"));
	const limitChild = limitManager.listRuns().find((run) => run.summary.name === "bg-scout")!;
	limitHarness.sessions.get("worker")!.emitTurnEnd();
	await limitSpawn;
	await waitFor(() => limitChild.summary.status === "limit");
	assert.equal(limitParent.summary.status, "limit");
	limitManager.dispose();
});

test("failed parent terminal state cancels active descendants with an explanatory message", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const rootSpawn = manager.spawn(ctx(), { tasks: [task("worker", { template: "worker" })] }, undefined, undefined);
	await waitFor(() => harness.sessions.has("worker"));
	const parent = manager.listRuns()[0]!;
	await manager.spawn(
		ctx(),
		{ tasks: [task("bg-scout", { agent: "scout", template: undefined, background: true })] },
		undefined,
		undefined,
		parent,
	);
	await waitFor(() => harness.sessions.has("bg-scout"));
	const child = manager.listRuns().find((run) => run.summary.name === "bg-scout")!;
	const workerSession = harness.sessions.get("worker")!;
	workerSession.stopReason = "error";
	workerSession.errorMessage = "provider failed";
	workerSession.release();
	await rootSpawn;
	await waitFor(() => child.summary.status === "cancelled");
	assert.equal(parent.summary.status, "failed");
	assert.match(child.summary.error ?? "", /status failed/);
	manager.dispose();
});

test("built-in read-only templates activate core read tools even when parent tools lack them", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const spawned = manager.spawn(
		ctx(),
		{ tasks: [task("a")] },
		undefined,
		undefined,
		undefined,
		["bash"],
	);
	await waitFor(() => harness.active === 1);
	const run = manager.listRuns()[0]!;
	assert.deepEqual(run.summary.tools, ["read", "grep", "find", "ls"]);
	harness.releaseAll();
	await spawned;

	const root = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-f5-"));
	const agentsDir = path.join(root, ".pi", "agents");
	fs.mkdirSync(agentsDir, { recursive: true });
	fs.writeFileSync(
		path.join(agentsDir, "reader.md"),
		`---\nname: reader\ndescription: Custom reader\ntools: read\n---\nRead only.`,
	);
	const rejected = await manager.spawn(
		ctx({ cwd: root }),
		{ tasks: [{ name: "custom", agent: "reader", task: "Map", context: "Brief" }] },
		undefined,
		undefined,
		undefined,
		["bash"],
	);
	assert.equal(rejected.details.isError, true);
	assert.match(rejected.details.runs[0]?.error ?? "", /not active in the parent/);
	manager.dispose();
	fs.rmSync(root, { recursive: true, force: true });
});

test("a foreground question returns a waiting handle; answer then wait collects the report", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);
	await waitFor(() => harness.active === 1);
	const run = manager.listRuns()[0]!;
	const question = manager.askParent(run, "Which API?", undefined);

	const handle = await spawned;
	assert.equal(handle.details.isError, false);
	assert.equal(handle.details.runs[0]?.status, "waiting");
	const handleText = handle.content[0]?.type === "text" ? handle.content[0].text : "";
	assert.match(handleText, /waiting for an answer/);
	assert.match(handleText, new RegExp(run.summary.id));
	assert.match(handleText, /action: "answer"/);
	assert.match(handleText, /action: "wait"/);

	const answered = await manager.control(
		ctx(),
		{ action: "answer", id: run.summary.id, message: "Use v2." },
		undefined,
	);
	assert.equal(answered.details.isError, false);
	assert.equal(await question, "Use v2.");
	harness.releaseAll();
	const waited = await manager.control(ctx(), { action: "wait", id: run.summary.id }, undefined);
	assert.equal(waited.details.runs[0]?.status, "completed");
	const waitedText = waited.content[0]?.type === "text" ? waited.content[0].text : "";
	assert.match(waitedText, /done/);
	manager.dispose();
});

test("a sibling foreground run keeps running after early return; updates stop and wait collects it", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const updates: unknown[] = [];
	const spawned = manager.spawn(
		ctx(),
		{ tasks: [task("a"), task("b")] },
		undefined,
		(update) => updates.push(update),
	);
	await waitFor(() => harness.active === 2);
	const byName = (name: string) => manager.listRuns().find((run) => run.summary.name === name)!;
	const runA = byName("a");
	const runB = byName("b");
	const question = manager.askParent(runA, "Pause?", undefined);
	const handle = await spawned;
	assert.equal(handle.details.runs.find((run) => run.name === "a")?.status, "waiting");
	assert.equal(handle.details.runs.find((run) => run.name === "b")?.status, "running");
	const updatesAfterReturn = updates.length;

	const sessionB = harness.sessions.get("b")!;
	sessionB.assistantText = "sibling done";
	sessionB.release();
	const waitedB = await manager.control(ctx(), { action: "wait", id: runB.summary.id }, undefined);
	assert.equal(waitedB.details.runs[0]?.status, "completed");
	assert.equal(runB.summary.output, "sibling done");
	assert.equal(updates.length, updatesAfterReturn, "onUpdate must not fire after the tool call returns");

	await manager.control(ctx(), { action: "answer", id: runA.summary.id, message: "go" }, undefined);
	await question;
	harness.sessions.get("a")!.release();
	await manager.control(ctx(), { action: "wait", id: runA.summary.id }, undefined);
	await new Promise((resolve) => setTimeout(resolve, 350));
	assert.equal(
		harness.sent.filter(([message]: any) => message?.customType === "subagent-complete").length,
		0,
	);
	manager.dispose();
});

test("a sibling foreground run that finishes after early return notifies the root", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const spawned = manager.spawn(ctx(), { tasks: [task("a"), task("b")] }, undefined, undefined);
	await waitFor(() => harness.active === 2);
	const runA = manager.listRuns().find((run) => run.summary.name === "a")!;
	const runB = manager.listRuns().find((run) => run.summary.name === "b")!;
	manager.askParent(runA, "Pause?", undefined).catch(() => {});
	const handle = await spawned;
	assert.equal(handle.details.runs.find((run) => run.name === "a")?.status, "waiting");
	const sessionB = harness.sessions.get("b")!;
	sessionB.assistantText = "later report";
	sessionB.release();
	await waitFor(() =>
		harness.sent.some((entry: any) => entry[0]?.customType === "subagent-complete"),
	);
	const completion = (harness.sent.find((entry: any) => entry[0]?.customType === "subagent-complete") as any)[0];
	assert.match(completion.content, new RegExp(runB.summary.id));
	assert.match(completion.content, /later report/);
	assert.equal(runB.summary.status, "completed");
	manager.dispose();
});

// --- Phase 2: control surface and orchestration ---

test("send on a completed run returns a hint to use resume", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);
	await waitFor(() => harness.active === 1);
	harness.releaseAll();
	await spawned;
	const run = manager.listRuns()[0]!;
	const sent = await manager.control(
		ctx(),
		{ action: "send", id: run.summary.id, message: "more" },
		undefined,
	);
	assert.equal(sent.details.isError, true);
	const text = sent.content[0]?.type === "text" ? sent.content[0].text : "";
	assert.match(text, /action: "resume"/);
	assert.equal(harness.sessions.get("a")!.promptCalls.length, 1);
	manager.dispose();
});

test("resume rejects active, retired, and evicted runs", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { retainedSessions: 1 });
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);
	await waitFor(() => harness.active === 1);
	const run = manager.listRuns()[0]!;
	await assert.rejects(
		manager.control(ctx(), { action: "resume", id: run.summary.id, message: "x" }, undefined),
		/action: "send"/,
	);
	harness.releaseAll();
	await spawned;

	run.retired = true;
	run.summary.retired = true;
	await assert.rejects(
		manager.control(ctx(), { action: "resume", id: run.summary.id, message: "x" }, undefined),
		/retired.*fresh subagent|fresh subagent.*handoff/i,
	);

	const second = manager.spawn(ctx(), { tasks: [task("b")] }, undefined, undefined);
	await waitFor(() => harness.active === 1);
	harness.releaseAll();
	await second;
	assert.equal(manager.getRun(run.summary.id), undefined);
	await assert.rejects(
		manager.control(ctx(), { action: "resume", id: run.summary.id, message: "x" }, undefined),
		/Unknown subagent/,
	);
	manager.dispose();
	await manager.control(ctx(), { action: "list" }, undefined);
});

test("a child can resume only its own direct child", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const rootSpawn = manager.spawn(ctx(), { tasks: [task("worker", { template: "worker" })] }, undefined, undefined);
	await waitFor(() => harness.sessions.has("worker"));
	const parent = manager.listRuns()[0]!;
	const nestedSpawn = manager.spawn(
		ctx(),
		{ tasks: [task("child", { agent: "scout", template: undefined })] },
		undefined,
		undefined,
		parent,
	);
	await waitFor(() => harness.sessions.has("child"));
	const childSession = harness.sessions.get("child")!;
	childSession.release();
	await nestedSpawn;
	const child = manager.listRuns().find((run) => run.summary.name === "child")!;

	childSession.hold();
	childSession.assistantText = "child resumed";
	const resumed = manager.control(
		ctx(),
		{ action: "resume", id: child.summary.id, message: "continue" },
		undefined,
		parent,
	);
	await waitFor(() => childSession.promptCalls.length === 2);
	childSession.release();
	const result = await resumed;
	assert.equal(result.details.isError, false);
	assert.equal(child.summary.output, "child resumed");

	await assert.rejects(
		manager.control(
			ctx(),
			{ action: "resume", id: parent.summary.id, message: "not mine" },
			undefined,
			child,
		),
		/not a direct child/,
	);
	harness.sessions.get("worker")!.release();
	await rootSpawn;
	manager.dispose();
});

test("lead template resolves, run rules apply, and a definition can override it", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const rejected = await manager.spawn(
		ctx(),
		{ tasks: [task("lead-bg", { template: "lead", background: true })] },
		undefined,
		undefined,
	);
	assert.equal(rejected.details.isError, true);
	assert.match(rejected.details.runs[0]?.error ?? "", /Write-capable subagents must run foreground/);

	const root = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-lead-"));
	const agentsDir = path.join(root, ".pi", "agents");
	fs.mkdirSync(agentsDir, { recursive: true });
	fs.writeFileSync(
		path.join(agentsDir, "lead.md"),
		`---\nname: lead\ndescription: Custom lead\ntools: read\n---\nCustom lead body.`,
	);

	const leadSpawn = manager.spawn(
		ctx(),
		{ tasks: [task("lead", { template: "lead" })] },
		undefined,
		undefined,
	);
	await waitFor(() => harness.active === 1);
	const leadRun = manager.listRuns().find((run) => run.summary.name === "lead")!;
	assert.equal(leadRun.summary.access, "write");
	assert.deepEqual(leadRun.spawnAllowlist, ["scout", "worker", "reviewer", "oracle"]);
	assert.match(leadRun.summary.role, /orchestrat/i);
	assert.ok(leadRun.summary.tools.includes("bash"));

	const nestedSpawn = manager.spawn(
		ctx(),
		{ tasks: [task("nested-worker", { agent: "worker", template: undefined })] },
		undefined,
		undefined,
		leadRun,
	);
	await waitFor(() => harness.sessions.has("nested-worker"));
	const nested = manager.listRuns().find((run) => run.summary.name === "nested-worker")!;
	assert.deepEqual(nested.spawnAllowlist, [], "maxDepth stops nesting at depth 2");
	harness.releaseAll();
	await Promise.all([leadSpawn, nestedSpawn]);

	const override = manager.spawn(
		ctx({ cwd: root }),
		{ tasks: [{ name: "lead-override", template: "lead", task: "Do", context: "Brief" }] },
		undefined,
		undefined,
	);
	await waitFor(() => harness.active === 1);
	const overridden = manager.listRuns().find((run) => run.summary.name === "lead-override")!;
	assert.equal(overridden.summary.access, "read");
	assert.deepEqual(overridden.summary.tools, ["read"]);
	assert.match(overridden.summary.role, /Custom lead body/);
	harness.releaseAll();
	await override;

	const agents = await manager.control(ctx({ cwd: root }), { action: "agents" }, undefined);
	const agentsText = agents.content[0]?.type === "text" ? agents.content[0].text : "";
	assert.match(agentsText, /lead \((template|project)\)/);
	manager.dispose();
	fs.rmSync(root, { recursive: true, force: true });
});

// --- Phase 3: context lifecycle ---

test("retired runs reject resume and show a retired marker", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);
	await waitFor(() => harness.active === 1);
	harness.releaseAll();
	await spawned;
	const run = manager.listRuns()[0]!;
	manager.markRunRetired(run);
	await assert.rejects(
		manager.control(ctx(), { action: "resume", id: run.summary.id, message: "more" }, undefined),
		/retired after context compaction.*fresh subagent/i,
	);
	const waited = await manager.control(ctx(), { action: "wait", id: run.summary.id }, undefined);
	const text = waited.content[0]?.type === "text" ? waited.content[0].text : "";
	assert.match(text, /retired/);
	manager.dispose();
});

test("overflow compaction warnings surface on the run", async () => {
	const harness = new Harness();
	const manager = managerFor(harness);
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);
	await waitFor(() => harness.active === 1);
	const session = harness.sessions.get("a")!;
	session.emitEvent({
		type: "compaction_end",
		reason: "overflow",
		result: undefined,
		aborted: false,
		willRetry: true,
	} as any);
	harness.releaseAll();
	await spawned;
	const run = manager.listRuns()[0]!;
	assert.ok(run.summary.warnings.some((warning) => /Context overflow triggered compaction/.test(warning)));
	manager.dispose();
});

test("context window at 80% requests one wrap-up and skips retired runs", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { maxTurns: 100 });
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);
	await waitFor(() => harness.active === 1);
	const run = manager.listRuns()[0]!;
	const session = harness.sessions.get("a")!;
	session.contextUsage = { tokens: 850, contextWindow: 1000, percent: 85 };
	session.emitTurnEnd();
	assert.equal(session.steerCalls.length, 1);
	assert.match(session.steerCalls[0]?.message ?? "", /context window nearly full \(85%\)/);
	session.emitTurnEnd();
	assert.equal(session.steerCalls.length, 1);
	harness.releaseAll();
	await spawned;
	manager.dispose();

	const belowHarness = new Harness();
	const belowManager = managerFor(belowHarness, { maxTurns: 100 });
	const belowSpawn = belowManager.spawn(ctx(), { tasks: [task("b")] }, undefined, undefined);
	await waitFor(() => belowHarness.active === 1);
	const belowRun = belowManager.listRuns()[0]!;
	const belowSession = belowHarness.sessions.get("b")!;
	belowSession.contextUsage = { tokens: 500, contextWindow: 1000, percent: 50 };
	belowSession.emitTurnEnd();
	assert.equal(belowSession.steerCalls.length, 0);
	belowRun.retired = true;
	belowSession.contextUsage = { tokens: 950, contextWindow: 1000, percent: 95 };
	belowSession.emitTurnEnd();
	assert.equal(belowSession.steerCalls.length, 0, "retired runs get no duplicate wrap-up steer");
	belowHarness.releaseAll();
	await belowSpawn;
	belowManager.dispose();
});

test("context wrap-up falls back to usage tokens and model contextWindow", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { maxTurns: 100 });
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);
	await waitFor(() => harness.active === 1);
	const run = manager.listRuns()[0]!;
	const session = harness.sessions.get("a")!;
	session.contextUsage = undefined;
	session.model = { contextWindow: 1000 };
	run.summary.usage.contextTokens = 900;
	session.emitTurnEnd();
	assert.equal(session.steerCalls.length, 1);
	assert.match(session.steerCalls[0]?.message ?? "", /context window nearly full \(90%\)/);
	harness.releaseAll();
	await spawned;
	manager.dispose();
});

test("resume resets the soft context wrap-up state", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { maxTurns: 100 });
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);
	await waitFor(() => harness.active === 1);
	const run = manager.listRuns()[0]!;
	const session = harness.sessions.get("a")!;
	session.contextUsage = { tokens: 850, contextWindow: 1000, percent: 85 };
	session.emitTurnEnd();
	assert.equal(session.steerCalls.length, 1);
	harness.releaseAll();
	await spawned;

	session.hold();
	session.contextUsage = { tokens: 860, contextWindow: 1000, percent: 86 };
	const resumed = manager.control(
		ctx(),
		{ action: "resume", id: run.summary.id, message: "more" },
		undefined,
	);
	await waitFor(() => session.promptCalls.length === 2);
	session.emitTurnEnd();
	assert.equal(session.steerCalls.length, 2);
	harness.releaseAll();
	await resumed;
	assert.equal(run.summary.status, "completed");
	manager.dispose();
});

// --- Phase 4 / C5 fork sizing ---

test("fork cap measures kept messages plus prompt, not discarded parent system text", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { forkMaxTokens: 2_000 });
	const messages = [
		{ role: "system", content: "x".repeat(200_000), timestamp: 1 },
		{ role: "user", content: "question", timestamp: 2 },
		{ role: "assistant", content: [{ type: "text", text: "answer" }], stopReason: "stop", timestamp: 3 },
	];
	const projectionCtx = ctx({
		sessionManager: {
			getSessionId: () => "fork-test",
			buildSessionProjection: () => ({ messages }),
		},
	});
	const spawned = manager.spawn(
		projectionCtx,
		{ tasks: [task("a", { fork: true })] },
		undefined,
		undefined,
	);
	await waitFor(() => harness.active === 1);
	const run = manager.listRuns()[0]!;
	assert.equal(run.summary.status, "running");
	assert.ok(!run.summary.warnings.some((warning) => /slimmed/i.test(warning)));
	harness.releaseAll();
	const result = await spawned;
	assert.equal(result.details.isError, false);
	manager.dispose();
});

test("oversized fork slims old tool results with a warning and keeps recent results", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { forkMaxTokens: 2_500 });
	const oldText = "x".repeat(8_000);
	const messages: any[] = [{ role: "user", content: "start", timestamp: 1 }];
	for (const id of ["c1", "c2"]) {
		messages.push({
			role: "assistant",
			content: [{ type: "toolCall", id, name: "read", arguments: { path: `${id}.ts` } }],
			stopReason: "toolUse",
			timestamp: 2,
		});
		messages.push({
			role: "toolResult",
			toolCallId: id,
			toolName: "read",
			content: [{ type: "text", text: oldText }],
			isError: false,
			timestamp: 3,
		});
	}
	for (const id of ["c3", "c4"]) {
		messages.push({
			role: "assistant",
			content: [{ type: "toolCall", id, name: "read", arguments: { path: `${id}.ts` } }],
			stopReason: "toolUse",
			timestamp: 4,
		});
		messages.push({
			role: "toolResult",
			toolCallId: id,
			toolName: "read",
			content: [{ type: "text", text: `recent ${id}` }],
			isError: false,
			timestamp: 5,
		});
	}
	messages.push({ role: "assistant", content: [{ type: "text", text: "final answer" }], stopReason: "stop", timestamp: 6 });
	const projectionCtx = ctx({
		sessionManager: {
			getSessionId: () => "fork-slim-test",
			buildSessionProjection: () => ({ messages }),
		},
	});
	const spawned = manager.spawn(
		projectionCtx,
		{ tasks: [task("a", { fork: true })] },
		undefined,
		undefined,
	);
	await waitFor(() => harness.active === 1);
	const run = manager.listRuns()[0]!;
	assert.ok(run.summary.warnings.some((warning) => /Fork context was slimmed/.test(warning)));
	const results = run.forkMessages.filter((message) => message.role === "toolResult") as any[];
	assert.equal(results.length, 4);
	assert.match(results[0].content[0].text, /omitted/);
	assert.match(results[1].content[0].text, /omitted/);
	assert.equal(results[2].content[0].text, "recent c3");
	assert.equal(results[3].content[0].text, "recent c4");
	const assistantTexts = run.forkMessages
		.filter((message) => message.role === "assistant")
		.map((message: any) => message.content[0]?.text)
		.filter(Boolean);
	assert.ok(assistantTexts.includes("final answer"));
	harness.releaseAll();
	await spawned;
	manager.dispose();
});

test("fork still fails clearly when protected recent context exceeds the cap", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { forkMaxTokens: 1_000 });
	const messages: any[] = [
		{ role: "user", content: "start", timestamp: 1 },
		{
			role: "assistant",
			content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } }],
			stopReason: "toolUse",
			timestamp: 2,
		},
		{
			role: "toolResult",
			toolCallId: "c1",
			toolName: "read",
			content: [{ type: "text", text: "x".repeat(12_000) }],
			isError: false,
			timestamp: 3,
		},
	];
	const projectionCtx = ctx({
		sessionManager: {
			getSessionId: () => "fork-fail-test",
			buildSessionProjection: () => ({ messages }),
		},
	});
	const result = await manager.spawn(
		projectionCtx,
		{ tasks: [task("a", { fork: true })] },
		undefined,
		undefined,
	);
	assert.equal(result.details.isError, true);
	assert.match(result.details.runs[0]?.error ?? "", /above the limit/);
	manager.dispose();
});

// --- Phase 4: durable results and files evidence ---

test("durable result refs surface and page exact full text through subagent_control", async () => {
	const harness = new Harness();
	const resultDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-page-results-"));
	const manager = managerFor(harness, { maxOutputChars: 2_000 }, harness.create, resultDir);
	const output = "A".repeat(120) + "B".repeat(120) + "C".repeat(60);
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);
	await waitFor(() => harness.active === 1);
	harness.sessions.get("a")!.assistantText = output;
	harness.releaseAll();
	const result = await spawned;
	const run = manager.listRuns()[0]!;
	assert.equal(run.summary.resultRef, "result:a#1");
	const spawnText = result.content[0]?.type === "text" ? result.content[0].text : "";
	assert.match(spawnText, /Result: result:a#1/);

	let offset: number | undefined = 0;
	let collected = "";
	while (offset !== undefined) {
		const page = await manager.control(
			ctx(),
			{ action: "result", ref: run.summary.resultRef, offset, maxChars: 70 },
			undefined,
		);
		const info = page.details.result!;
		assert.equal(info.offset, offset);
		const pageText = page.content[0]?.type === "text" ? page.content[0].text : "";
		const chunk = info.nextOffset === undefined ? pageText : pageText.split("\n\n[Result ")[0]!;
		collected += chunk;
		if (info.nextOffset !== undefined) assert.match(pageText, /next offset: \d+/);
		offset = info.nextOffset;
	}
	assert.equal(collected, output);

	const byId = await manager.control(
		ctx(),
		{ action: "result", id: run.summary.id, maxChars: 1_000 },
		undefined,
	);
	assert.equal(byId.content[0]?.type === "text" ? byId.content[0].text : "", output);

	await assert.rejects(
		manager.control(ctx(), { action: "result", ref: run.summary.resultRef, offset: Number.NaN }, undefined),
		/offset must be a finite integer/,
	);
	await assert.rejects(manager.control(ctx(), { action: "result" }, undefined), /requires a ref or id/);
	manager.dispose();
	fs.rmSync(resultDir, { recursive: true, force: true });
});

test("result refs survive run eviction and manager restart", async () => {
	const harness = new Harness();
	const resultDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-durable-results-"));
	const manager = managerFor(harness, { retainedSessions: 1 }, harness.create, resultDir);
	const firstSpawn = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);
	await waitFor(() => harness.active === 1);
	harness.sessions.get("a")!.assistantText = "archived one";
	harness.releaseAll();
	await firstSpawn;
	const first = manager.listRuns().find((run) => run.summary.name === "a")!;
	const ref = first.summary.resultRef!;

	const secondSpawn = manager.spawn(ctx(), { tasks: [task("b")] }, undefined, undefined);
	await waitFor(() => harness.active === 1);
	harness.releaseAll();
	await secondSpawn;
	assert.equal(manager.getRun(first.summary.id), undefined, "first run session evicted");

	const byRef = await manager.control(ctx(), { action: "result", ref }, undefined);
	assert.equal(byRef.content[0]?.type === "text" ? byRef.content[0].text : "", "archived one");
	const byId = await manager.control(ctx(), { action: "result", id: first.summary.id }, undefined);
	assert.equal(byId.content[0]?.type === "text" ? byId.content[0].text : "", "archived one");

	const freshHarness = new Harness();
	const fresh = managerFor(freshHarness, {}, freshHarness.create, resultDir);
	const afterRestart = await fresh.control(ctx(), { action: "result", ref }, undefined);
	assert.equal(afterRestart.content[0]?.type === "text" ? afterRestart.content[0].text : "", "archived one");
	manager.dispose();
	fresh.dispose();
	fs.rmSync(resultDir, { recursive: true, force: true });
});

test("result pruning respects retainedResults while counters continue", async () => {
	const harness = new Harness();
	const resultDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-prune-results-"));
	const manager = managerFor(
		harness,
		{ retainedResults: 2 },
		harness.create,
		resultDir,
	);
	const refs: string[] = [];
	for (let index = 0; index < 3; index += 1) {
		const spawned = manager.spawn(ctx(), { tasks: [task("same")] }, undefined, undefined);
		await waitFor(() => harness.active === 1);
		harness.releaseAll();
		await spawned;
		refs.push(manager.listRuns().find((run) => run.summary.status === "completed" && run.summary.resultRef)!.summary.resultRef!);
	}
	assert.deepEqual(refs, ["result:same#1", "result:same#2", "result:same#3"]);
	await assert.rejects(
		manager.control(ctx(), { action: "result", ref: refs[0] }, undefined),
		/not found|pruned/,
	);
	const third = await manager.control(ctx(), { action: "result", ref: refs[2] }, undefined);
	assert.equal(third.content[0]?.type === "text" ? third.content[0].text : "", "done");
	manager.dispose();
	fs.rmSync(resultDir, { recursive: true, force: true });
});

test("result persistence failures degrade to a warning without losing the run", async () => {
	const harness = new Harness();
	const failing = { record() { throw new Error("disk full"); } } as unknown as ResultStore;
	const manager = managerFor(harness, {}, harness.create, failing);
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);
	await waitFor(() => harness.active === 1);
	harness.releaseAll();
	const result = await spawned;
	assert.equal(result.details.isError, false);
	const run = manager.listRuns()[0]!;
	assert.equal(run.summary.status, "completed");
	assert.equal(run.summary.output, "done");
	assert.equal(run.summary.resultRef, undefined);
	assert.ok(run.summary.warnings.some((warning) => /Could not persist result: disk full/.test(warning)));
	manager.dispose();
});

test("nested result reads are scoped to direct children and root archived ids work", async () => {
	const harness = new Harness();
	const resultDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-nested-results-"));
	const manager = managerFor(harness, {}, harness.create, resultDir);
	const rootSpawn = manager.spawn(ctx(), { tasks: [task("worker", { template: "worker" })] }, undefined, undefined);
	await waitFor(() => harness.sessions.has("worker"));
	const parent = manager.listRuns()[0]!;
	const nestedSpawn = manager.spawn(
		ctx(),
		{ tasks: [task("child", { agent: "scout", template: undefined })] },
		undefined,
		undefined,
		parent,
	);
	await waitFor(() => harness.sessions.has("child"));
	harness.sessions.get("child")!.assistantText = "child report";
	harness.sessions.get("child")!.release();
	await nestedSpawn;
	const child = manager.listRuns().find((run) => run.summary.name === "child")!;
	const read = await manager.control(
		ctx(),
		{ action: "result", id: child.summary.id },
		undefined,
		parent,
	);
	assert.equal(read.content[0]?.type === "text" ? read.content[0].text : "", "child report");
	const readByRef = await manager.control(
		ctx(),
		{ action: "result", ref: child.summary.resultRef },
		undefined,
		parent,
	);
	assert.equal(readByRef.content[0]?.type === "text" ? readByRef.content[0].text : "", "child report");
	// A sibling run of the parent is not visible to the child caller or its parent.
	const otherSpawn = manager.spawn(ctx(), { tasks: [task("other")] }, undefined, undefined);
	await waitFor(() => harness.sessions.has("other"));
	harness.sessions.get("other")!.release();
	await otherSpawn;
	const other = manager.listRuns().find((run) => run.summary.name === "other")!;
	await assert.rejects(
		manager.control(ctx(), { action: "result", id: other.summary.id }, undefined, child),
		/not a direct child/,
	);
	await assert.rejects(
		manager.control(ctx(), { action: "result", ref: other.summary.resultRef }, undefined, parent),
		/not for a direct child/,
	);
	harness.sessions.get("worker")!.release();
	await rootSpawn;
	manager.dispose();
	fs.rmSync(resultDir, { recursive: true, force: true });
});

test("tasks embed files evidence and reject bad files per task without failing siblings", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-files-"));
	const resultDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-files-results-"));
	fs.writeFileSync(path.join(root, "plan.md"), "hello");
	const harness = new Harness();
	const manager = managerFor(harness, {}, harness.create, resultDir);
	const context = ctx({ cwd: root });
	const spawned = manager.spawn(
		context,
		{
			tasks: [
				task("good", { files: ["plan.md"] }),
				task("bad", { files: ["missing.md"] }),
				task("good2", { files: [path.join(root, "plan.md")] }),
			],
		},
		undefined,
		undefined,
	);
	await waitFor(() => harness.active === 2);
	const good = manager.listRuns().find((run) => run.summary.name === "good")!;
	const bad = manager.listRuns().find((run) => run.summary.name === "bad")!;
	const good2 = manager.listRuns().find((run) => run.summary.name === "good2")!;
	assert.equal(bad.summary.status, "failed");
	assert.match(bad.summary.error ?? "", /file not found: missing\.md/);
	const goodPrompt = harness.sessions.get("good")!.promptCalls[0]!.text;
	assert.match(goodPrompt, /<files>/);
	assert.match(goodPrompt, /<file name="plan\.md" bytes="5">\nhello\n<\/file>/);
	const good2Prompt = harness.sessions.get("good2")!.promptCalls[0]!.text;
	assert.match(good2Prompt, /<file name="plan\.md" bytes="5">\nhello\n<\/file>/);
	harness.releaseAll();
	const result = await spawned;
	assert.deepEqual(
		result.details.runs.map((run) => [run.name, run.status]).sort(),
		[
			["bad", "failed"],
			["good", "completed"],
			["good2", "completed"],
		],
	);
	assert.equal(good.summary.status, "completed");
	assert.equal(good2.summary.status, "completed");
	const ref = good.summary.resultRef!;
	const refSpawn = manager.spawn(
		context,
		{ tasks: [task("with-ref", { files: [ref] })] },
		undefined,
		undefined,
	);
	await waitFor(() => harness.sessions.has("with-ref"));
	const refPrompt = harness.sessions.get("with-ref")!.promptCalls[0]!.text;
	assert.match(refPrompt, new RegExp(`<file name="${ref.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")}" bytes="4">\\ndone\\n</file>`));
	harness.sessions.get("with-ref")!.release();
	await refSpawn;
	manager.dispose();
	fs.rmSync(root, { recursive: true, force: true });
	fs.rmSync(resultDir, { recursive: true, force: true });
});
