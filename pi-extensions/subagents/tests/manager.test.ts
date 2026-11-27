import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import type { AgentSession, AgentSessionEvent, ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import { SubagentManager } from "../manager.ts";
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
): SubagentManager {
	return new SubagentManager(harness.pi, { ...config, ...overrides }, create);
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
		{ action: "send", id: run.summary.id, message: "one more" },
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
		{ action: "send", id: run.summary.id, message: "/not-an-extension-command" },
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
		{ action: "send", id: run.summary.id, message: "first" },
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
	assert.match(result.details.runs[0]?.error ?? "", /between 1 and 500/);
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
	manager.dispose();
});

test("an unanswered question times out and the run can finish", async () => {
	const harness = new Harness();
	const manager = managerFor(harness, { questionTimeoutMs: 20 });
	const spawned = manager.spawn(ctx(), { tasks: [task("a")] }, undefined, undefined);

	await waitFor(() => harness.active === 1);
	const run = manager.listRuns()[0]!;
	await assert.rejects(manager.askParent(run, "Anybody there?", undefined), /timed out/);
	harness.releaseAll();
	await spawned;
	assert.equal(run.summary.status, "completed");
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
		{ action: "send", id: run.summary.id, message: "try again" },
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
	assert.ok(text.includes("listed (project)"));
	assert.match(text, /Listed agent/);
	assert.equal(result.details.action, "agents");
	manager.dispose();
	fs.rmSync(root, { recursive: true, force: true });
});
