import { randomUUID } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
	AgentSession,
	AgentSessionEvent,
	AgentToolResult,
	AgentToolUpdateCallback,
	ExtensionAPI,
	ExtensionContext,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { createChildSession } from "./child.ts";
import { loadConfig } from "./config.ts";
import { availableAgentNames, loadAgentDefinitions, resolveAgentPreset } from "./definitions.ts";
import {
	formatDuration,
	formatToolCall,
	formatUsageStats,
	oneLine,
	statusIcon,
	truncateChars,
} from "./format.ts";
import { buildForkMessages, estimateMessageTokens, estimateTokens, slimForkMessages } from "./fork.ts";
import { prepareFiles, renderFilesBlock } from "./evidence.ts";
import { modelRef, resolveTaskModel } from "./models.ts";
import { TEMPLATES, buildPreamble, buildRole, buildTaskPrompt } from "./prompts.ts";
import { ResultStore, resultText } from "./results.ts";
import { SpecError, checkForkCap, isWriter, resolveLimits, resolveTools, validateSpec } from "./validate.ts";
import type {
	Config,
	ControlDetails,
	ControlParams,
	Run,
	RunStatus,
	QuestionDetails,
	RunSummary,
	SpawnParams,
	SubagentDetails,
	TemplateName,
	TaskSpec,
	UsageStats,
} from "./types.ts";

type UpdateCallback = AgentToolUpdateCallback<SubagentDetails>;

interface SendOutcome {
	text: string;
	isError: boolean;
}

function emptyUsage(): UsageStats {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
		contextTokens: 0,
		turns: 0,
	};
}

function addUsage(target: UsageStats, message: AssistantMessage): void {
	const usage = message.usage;
	if (!usage) return;
	target.input += usage.input ?? 0;
	target.output += usage.output ?? 0;
	target.cacheRead += usage.cacheRead ?? 0;
	target.cacheWrite += usage.cacheWrite ?? 0;
	target.cost += usage.cost?.total ?? 0;
	target.contextTokens = usage.totalTokens ?? target.contextTokens;
}

function makeId(): string {
	return randomUUID().slice(0, 8);
}

function sanitizeName(value: string | undefined, fallback: string): string {
	const cleaned = (value ?? "").trim().replace(/\s+/g, "-").replace(/[^\w.-]+/g, "_");
	return (cleaned || fallback).slice(0, 60);
}

function isActive(run: Run): boolean {
	return (
		run.summary.status === "queued" ||
		run.summary.status === "running" ||
		run.summary.status === "waiting"
	);
}

function abortStatus(run: Run): RunStatus {
	if (
		run.abortReason === "aborted" ||
		run.abortReason === "cancelled" ||
		run.abortReason === "timeout" ||
		run.abortReason === "limit"
	) {
		return run.abortReason;
	}
	return "failed";
}

function isFailure(run: Run): boolean {
	return (
		run.summary.status === "failed" ||
		run.summary.status === "aborted" ||
		run.summary.status === "cancelled" ||
		run.summary.status === "timeout" ||
		run.summary.status === "limit"
	);
}

function dropWaitingWaiters(run: Run): void {
	run.waitingWaiters?.splice(0);
}

function notifyWaitingWaiters(run: Run): void {
	const waiters = run.waitingWaiters?.splice(0) ?? [];
	for (const waiter of waiters) waiter();
}

function messageText(message: AssistantMessage): string {
	const parts: string[] = [];
	for (const part of message.content) {
		if (part.type === "text" && typeof part.text === "string") parts.push(part.text);
	}
	return parts.join("\n").trim();
}

function runOutput(run: Run): string {
	// A fork child's session holds a copy of the parent transcript, so
	// getLastAssistantText() would return the parent's last answer as the child's
	// result when the child never replied. Only trust text the child produced.
	if (run.summary.fork) return run.summary.output?.trim() ?? "";
	return run.session?.getLastAssistantText()?.trim() ?? "";
}

function cloneSummary(run: Run): RunSummary {
	const summary = run.summary;
	return {
		...summary,
		tools: [...summary.tools],
		warnings: [...summary.warnings],
		files: [...summary.files],
		usage: { ...summary.usage },
		output: summary.output ?? runOutput(run),
	};
}

export class SubagentManager {
	private readonly runs = new Map<string, Run>();
	private readonly queue: Run[] = [];
	private readonly active = new Set<Run>();
	private writeOwner: Run | undefined;
	private readonly writeQueue: Array<{ run: Run; resolve: (acquired: boolean) => void }> = [];
	private readonly subtreeWriteOwners = new Map<string, Run>();
	private readonly subtreeWriteQueues = new Map<
		string,
		Array<{ run: Run; resolve: (acquired: boolean) => void }>
	>();
	private rootCtx: ExtensionContext | undefined;
	private rootSessionId: string | undefined;
	private widgetTimer: ReturnType<typeof setTimeout> | undefined;
	private stallTimer: ReturnType<typeof setInterval> | undefined;
	private readonly pendingCompletions = new Map<string, { summary: RunSummary; attempts: number; timer?: ReturnType<typeof setTimeout> }>();
	private disposed = false;

	private readonly pi: ExtensionAPI;
	private readonly config: Config;
	private readonly createSession: (run: Run) => Promise<AgentSession>;
	private readonly resultStore: ResultStore;

	constructor(
		pi: ExtensionAPI,
		config: Config = loadConfig(),
		createSession?: (run: Run) => Promise<AgentSession>,
		resultStore?: ResultStore | string,
	) {
		this.pi = pi;
		this.config = config;
		this.createSession = createSession ?? ((run) => createChildSession(run, this));
		this.resultStore =
			typeof resultStore === "string"
				? new ResultStore(resultStore)
				: (resultStore ?? new ResultStore());
		this.startStallTimer();
	}

	private startStallTimer(): void {
		if (this.stallTimer) return;
		this.stallTimer = setInterval(() => this.checkStalls(), 5_000);
		this.stallTimer.unref?.();
	}

	bind(ctx: ExtensionContext): void {
		if (this.rootSessionId && this.rootSessionId !== ctx.sessionManager.getSessionId()) {
			this.dispose();
		}
		this.disposed = false;
		this.startStallTimer();
		this.rootCtx = ctx;
		this.rootSessionId = ctx.sessionManager.getSessionId();
		this.retainRuns();
		this.updateWidget();
		void this.flushPendingCompletions();
	}

	dispose(): void {
		this.disposed = true;
		if (this.widgetTimer) {
			clearTimeout(this.widgetTimer);
			this.widgetTimer = undefined;
		}
		if (this.stallTimer) {
			clearInterval(this.stallTimer);
			this.stallTimer = undefined;
		}
		for (const pending of this.pendingCompletions.values()) {
			if (pending.timer) clearTimeout(pending.timer);
		}
		this.pendingCompletions.clear();
		for (const run of this.runs.values()) {
			run.done = true;
			run.writeRelease?.();
			run.writeRelease = undefined;
			run.writeCancel?.();
			run.writeCancel = undefined;
			const startWaiter = run.startWaiter;
			run.startWaiter = undefined;
			startWaiter?.(false);
			if (run.timer) clearTimeout(run.timer);
			if (run.softTimer) clearTimeout(run.softTimer);
			dropWaitingWaiters(run);
			this.rejectQuestion(run, new Error("Subagent manager disposed."));
			const startupReject = run.startupReject;
			run.startupReject = undefined;
			startupReject?.(new Error("Subagent manager disposed."));
			const waiters = run.waiters.splice(0);
			for (const waiter of waiters) waiter();
			try {
				run.unsubscribe?.();
			} catch {
				// ignore
			}
			try {
				void run.session?.abort()?.catch(() => {});
				run.session?.dispose();
			} catch {
				// ignore
			}
		}
		this.runs.clear();
		this.queue.length = 0;
		this.active.clear();
		this.writeOwner = undefined;
		for (const entry of this.writeQueue.splice(0)) {
			entry.run.writeCancel = undefined;
			entry.resolve(false);
		}
		for (const queue of this.subtreeWriteQueues.values()) {
			for (const entry of queue) {
				entry.run.writeCancel = undefined;
				entry.resolve(false);
			}
		}
		this.subtreeWriteQueues.clear();
		this.subtreeWriteOwners.clear();
		try {
			this.rootCtx?.ui.setWidget("subagents", undefined);
		} catch {
			// ignore
		}
		this.rootCtx = undefined;
		this.rootSessionId = undefined;
	}

	getRun(id: string): Run | undefined {
		return this.runs.get(id);
	}

	/** Root wait/list-all sees only root tasks; nested callers see their direct children. */
	private directChildren(callerRun?: Run): Run[] {
		if (callerRun) return this.listRuns(callerRun);
		return this.listRuns().filter((run) => run.summary.depth === 1);
	}

	listRuns(callerRun?: Run): Run[] {
		return [...this.runs.values()]
			.filter((run) => !callerRun || run.parentRunId === callerRun.summary.id)
			.sort((a, b) => {
			const activeA = isActive(a) ? 1 : 0;
			const activeB = isActive(b) ? 1 : 0;
			if (activeA !== activeB) return activeB - activeA;
				return b.summary.createdAt - a.summary.createdAt;
			});
	}

	async spawn(
		ctx: ExtensionToolContext,
		params: SpawnParams,
		signal: AbortSignal | undefined,
		onUpdate: UpdateCallback | undefined,
		parentRun?: Run,
		availableTools?: string[],
	): Promise<AgentToolResult<SubagentDetails>> {
		const specs = params.tasks ?? [];
		if (specs.length === 0) {
			return this.spawnError("No tasks provided.", []);
		}
		if (specs.length > this.config.maxTasksPerCall) {
			return this.spawnError(
				`Too many tasks (${specs.length}). The limit is ${this.config.maxTasksPerCall}.`,
				[],
			);
		}

		const maxDepth = this.config.maxDepth ?? 2;
		if (parentRun && maxDepth < 2) {
			return this.spawnError("Nesting is disabled by maxDepth.", []);
		}
		if (parentRun && parentRun.done) {
			return this.spawnError("The parent subagent is no longer running.", []);
		}
		const depth = parentRun ? parentRun.depth + 1 : 1;
		if (depth > maxDepth) {
			return this.spawnError(`Nesting depth ${depth} exceeds maxDepth ${maxDepth}.`, []);
		}

		const parentTools = availableTools ?? this.pi.getActiveTools();
		const runs: Run[] = [];
		let warned = false;
		for (const spec of specs) {
			let run: Run;
			try {
				run = this.buildRun(spec, ctx, parentTools, parentRun, depth);
			} catch (error) {
				run = this.failedRun(spec, error instanceof Error ? error.message : String(error), parentRun, depth);
			}
			if (run.summary.warnings.length > 0) {
				if (warned) run.summary.warnings = [];
				else warned = true;
			}
			this.runs.set(run.summary.id, run);
			runs.push(run);
		}
		// Failed builds never reach completeRun, so trim retained runs here too.
		this.retainRuns();

		let acceptingUpdates = true;
		const update = onUpdate
			? () => {
					if (!acceptingUpdates) return;
					onUpdate({
						content: [{ type: "text", text: this.renderSpawnContent(runs, true) }],
						details: this.details(runs, false),
					});
				}
			: undefined;

		const foreground = runs.filter((run) => !run.summary.background && run.summary.status !== "failed");
		const background = runs.filter((run) => run.summary.background && run.summary.status !== "failed");

		const foregroundPromises = foreground.map((run) => this.startRun(run, update, signal));
		for (const run of background) {
			void this.startRun(run, undefined, undefined);
		}
		let returnedWaiting = false;
		if (foregroundPromises.length > 0) {
			const allDone = Promise.all(foregroundPromises).then(() => undefined);
			const waiter = this.waitForAnyWaiting(foreground);
			const waitingRun = await Promise.race([allDone, waiter.promise]);
			waiter.cleanup();
			if (waitingRun) {
				returnedWaiting = true;
				acceptingUpdates = false;
				for (const run of foreground) {
					if (!run.done && isActive(run)) run.notifyOnComplete = true;
				}
				// Sibling foreground runs keep running under the manager; their
				// completion is collectable by wait or delivered as a notification.
				void allDone.catch(() => {});
			}
		}

		const isError = runs.some(isFailure);
		return {
			content: [{ type: "text", text: this.renderSpawnContent(runs, returnedWaiting) }],
			details: this.details(runs, isError),
			isError,
		};
	}

	async control(
		ctx: ExtensionToolContext,
		params: ControlParams,
		signal: AbortSignal | undefined,
		callerRun?: Run,
	): Promise<AgentToolResult<ControlDetails>> {
		if (params.action === "agents") {
			if (callerRun) throw new Error("Only the root agent can list agent definitions.");
			const definitions = loadAgentDefinitions(ctx.cwd, ctx.isProjectTrusted());
			const lines = availableAgentNames(definitions).map((name) => {
				const preset = resolveAgentPreset({ agent: name }, definitions);
				if (!preset) return name;
				const model = preset.model ? ` · ${preset.model}` : "";
				const thinking = preset.thinking ? ` · thinking:${preset.thinking}` : "";
				const spawn = preset.spawnAgents.length > 0 ? ` · spawns: ${preset.spawnAgents.join(",")}` : "";
				return `${preset.name} (${preset.source}) · ${preset.access}${model}${thinking}${spawn} — ${preset.description}`;
			});
			return {
				content: [
					{
						type: "text",
						text: truncateChars(
							[`${lines.length} agent definition${lines.length === 1 ? "" : "s"}.`, ...lines].join("\n"),
							this.config.maxCombinedChars ?? 120_000,
							"Agent definitions",
						),
					},
				],
				details: { action: "agents", runs: [], isError: false },
				isError: false,
			};
		}

		if (params.action === "list") {
			const runs = this.listRuns(callerRun);
			return {
				content: [{ type: "text", text: this.renderControlContent("list", runs) }],
				details: { action: "list", runs: runs.map(cloneSummary), isError: false },
				isError: false,
			};
		}

		if (params.action === "wait") {
			const targets = params.id
				? [this.requireRun(params.id, callerRun)]
				: this.directChildren(callerRun).filter(isActive);
			if (targets.length === 0) {
				return {
					content: [{ type: "text", text: "No active subagents to wait for." }],
					details: { action: "wait", runs: [], isError: false },
					isError: false,
				};
			}
			const waited = await Promise.all(targets.map((run) => this.waitForRun(run, signal)));
			this.retainRuns();
			const aborted = waited.some((result) => result === "aborted");
			const isError = targets.some(isFailure);
			return {
				content: [
					{
						type: "text",
						text: aborted
							? "Wait cancelled; the subagents are still running in the background.\n\n" +
								this.renderControlContent("wait", targets)
							: this.renderControlContent("wait", targets),
					},
				],
				details: { action: "wait", runs: targets.map(cloneSummary), isError },
				isError,
			};
		}

		if (params.action === "send") {
			const run = this.requireRun(params.id, callerRun);
			const message = params.message?.trim();
			if (!message) throw new Error("send requires a non-empty message.");
			const result = await this.send(run, message);
			return {
				content: [{ type: "text", text: result.text }],
				details: { action: "send", runs: [cloneSummary(run)], isError: result.isError },
				isError: result.isError,
			};
		}

		if (params.action === "result") {
			const { artifact, liveRun } = this.resolveResult(params, callerRun);
			const full = resultText(artifact);
			const offset = this.normalizePageNumber(params.offset, "offset", 0, 0, 10_000_000);
			const maxChars = this.normalizePageNumber(
				params.maxChars,
				"maxChars",
				Math.min(8_000, this.config.maxOutputChars ?? 8_000),
				1,
				200_000,
			);
			const start = Math.min(offset, full.length);
			const end = Math.min(full.length, start + maxChars);
			const nextOffset = end < full.length ? end : undefined;
			let text: string;
			if (start >= full.length && full.length > 0) {
				text = `[Offset ${start} is past the end of ${artifact.ref} (${full.length} characters).]`;
			} else if (nextOffset !== undefined) {
				text =
					`${full.slice(start, end)}\n\n` +
					`[Result ${artifact.ref}: showing characters ${start}-${end} of ${full.length}; next offset: ${nextOffset}]`;
			} else {
				text = full.slice(start, end) || "(no output)";
			}
			return {
				content: [{ type: "text", text }],
				details: {
					action: "result",
					runs: liveRun ? [cloneSummary(liveRun)] : [],
					isError: false,
					result: {
						ref: artifact.ref,
						offset: start,
						totalChars: full.length,
						nextOffset,
						truncated: nextOffset !== undefined,
					},
				},
				isError: false,
			};
		}

		if (params.action === "resume") {
			const run = this.requireRun(params.id, callerRun);
			const message = params.message?.trim();
			if (!message) throw new Error("resume requires a non-empty message.");
			if (isActive(run) || run.summary.status === "queued") {
				throw new Error(
					`Subagent ${run.summary.name} [${run.summary.id}] is ${run.summary.status}; use subagent_control({ action: "send", id: "${run.summary.id}", message }) to steer or answer it.`,
				);
			}
			if (!run.done) {
				throw new Error(
					`Subagent ${run.summary.name} [${run.summary.id}] is still active; use subagent_control({ action: "send", id: "${run.summary.id}", message }) to steer or answer it.`,
				);
			}
			if (run.retired || run.summary.retired) {
				throw new Error(
					`Subagent ${run.summary.name} [${run.summary.id}] is retired after context compaction. Start a fresh subagent with a handoff instead.`,
				);
			}
			const result = await this.resumeCompleted(run, message);
			this.retainRuns();
			return {
				content: [{ type: "text", text: result.text }],
				details: { action: "resume", runs: [cloneSummary(run)], isError: result.isError },
				isError: result.isError,
			};
		}

		if (params.action === "answer") {
			if (callerRun) throw new Error("Only the root agent can answer a child question.");
			const run = this.requireRun(params.id);
			const message = params.message?.trim();
			if (!message) throw new Error("answer requires a non-empty message.");
			if (!run.question) {
				if (run.done) {
					return {
						content: [
							{
								type: "text",
								text: `${run.summary.name} [${run.summary.id}] is already ${run.summary.status}; no question is pending.`,
							},
						],
						details: { action: "answer", runs: [cloneSummary(run)], isError: false },
						isError: false,
					};
				}
				if (run.lastAnsweredQuestion) {
					return {
						content: [
							{
								type: "text",
								text: `Question "${oneLine(run.lastAnsweredQuestion.text, 80)}" was already answered; ${run.summary.name} [${run.summary.id}] is ${run.summary.status}.`,
							},
						],
						details: { action: "answer", runs: [cloneSummary(run)], isError: false },
						isError: false,
					};
				}
				throw new Error(`Subagent ${run.summary.id} has no pending question.`);
			}
			this.answerQuestion(run, message);
			return {
				content: [{ type: "text", text: `Answered ${run.summary.name} [${run.summary.id}].` }],
				details: { action: "answer", runs: [cloneSummary(run)], isError: false },
				isError: false,
			};
		}

		if (params.action === "cancel") {
			const run = this.requireRun(params.id, callerRun);
			const wasDone = run.done;
			await this.cancel(run);
			return {
				content: [
					{
						type: "text",
						text: wasDone
							? `${run.summary.name} [${run.summary.id}] is already ${run.summary.status}.`
							: `Cancel requested for ${run.summary.name} [${run.summary.id}] (${run.summary.status}).`,
					},
				],
				details: { action: "cancel", runs: [cloneSummary(run)], isError: false },
				isError: false,
			};
		}

		return {
			content: [{ type: "text", text: `Unknown action: ${(params as { action?: string }).action}` }],
			details: { action: "error", runs: [], isError: true },
			isError: true,
		};
	}

	private waitForAnyWaiting(runs: Run[]): {
		promise: Promise<Run | undefined>;
		cleanup: () => void;
	} {
		let cleanup = () => {};
		const promise = new Promise<Run | undefined>((resolve) => {
			let settled = false;
			const listeners: Array<{ run: Run; fn: () => void }> = [];
			const finish = (run?: Run) => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve(run);
			};
			cleanup = () => {
				for (const { run, fn } of listeners) {
					const list = run.waitingWaiters;
					if (!list) continue;
					const index = list.indexOf(fn);
					if (index >= 0) list.splice(index, 1);
				}
				listeners.length = 0;
			};
			let alreadyWaiting: Run | undefined;
			for (const run of runs) {
				if (run.done) continue;
				if (run.summary.status === "waiting") {
					alreadyWaiting = run;
					break;
				}
				const fn = () => {
					if (!run.done && run.summary.status === "waiting") finish(run);
				};
				if (!run.waitingWaiters) run.waitingWaiters = [];
				run.waitingWaiters.push(fn);
				listeners.push({ run, fn });
			}
			if (alreadyWaiting) finish(alreadyWaiting);
		});
		return { promise, cleanup };
	}

	private normalizePageNumber(
		value: unknown,
		name: string,
		fallback: number,
		min: number,
		max: number,
	): number {
		if (value === undefined) return fallback;
		if (typeof value !== "number" || !Number.isFinite(value)) {
			throw new Error(`${name} must be a finite integer.`);
		}
		return Math.min(max, Math.max(min, Math.floor(value)));
	}

	private resolveResult(
		params: ControlParams,
		callerRun?: Run,
	): { artifact: import("./results.ts").ResultArtifact; liveRun?: Run } {
		const ref = params.ref?.trim();
		if (ref) {
			const artifact = this.resultStore.readByRef(ref);
			if (callerRun && artifact.parentRunId !== callerRun.summary.id) {
				throw new Error(
					`Result ${artifact.ref} is not for a direct child of ${callerRun.summary.name}.`,
				);
			}
			const liveRun = this.runs.get(artifact.runId);
			return {
				artifact,
				liveRun:
					liveRun && (!callerRun || liveRun.parentRunId === callerRun.summary.id)
						? liveRun
						: undefined,
			};
		}
		if (!params.id) throw new Error("result requires a ref or id.");
		const live = this.runs.get(params.id);
		if (live && callerRun && live.parentRunId !== callerRun.summary.id) {
			throw new Error(`Subagent ${params.id} is not a direct child of ${callerRun.summary.name}.`);
		}
		let artifact: import("./results.ts").ResultArtifact | undefined;
		if (live?.summary.resultRef) {
			try {
				artifact = this.resultStore.readByRef(live.summary.resultRef);
			} catch {
				artifact = undefined;
			}
		}
		if (!artifact && live) {
			try {
				artifact = this.resultStore.readByRunId(params.id);
			} catch {
				throw new Error(`Subagent ${live.summary.name} [${params.id}] has no stored result yet.`);
			}
		}
		if (!artifact) {
			artifact = this.resultStore.readByRunId(params.id);
			if (callerRun && artifact.parentRunId !== callerRun.summary.id) {
				throw new Error(
					`Result ${artifact.ref} is not for a direct child of ${callerRun.summary.name}.`,
				);
			}
		}
		return { artifact, liveRun: live };
	}

	private spawnError(message: string, runs: Run[]): AgentToolResult<SubagentDetails> {
		return {
			content: [{ type: "text", text: message }],
			details: { runs: runs.map(cloneSummary), isError: true },
			isError: true,
		};
	}

	private buildRun(
		spec: TaskSpec,
		ctx: ExtensionToolContext,
		parentTools: string[],
		parentRun: Run | undefined,
		depth: number,
	): Run {
		const definitions = loadAgentDefinitions(ctx.cwd, ctx.isProjectTrusted());
		const preset = validateSpec(spec, definitions);

		if (parentRun) {
			const target = spec.agent ?? spec.template;
			if (!target || !parentRun.spawnAllowlist.includes(target)) {
				const allowed = parentRun.spawnAllowlist.length > 0 ? parentRun.spawnAllowlist.join(", ") : "none";
				throw new SpecError(
					`${parentRun.summary.name} may spawn only: ${allowed}. Choose an allowed agent.`,
				);
			}
		}

		const { access, tools } = resolveTools(spec, preset, parentTools);
		const model = resolveTaskModel(ctx, spec.model ?? preset?.model, this.config.allowedModels ?? []);
		const thinking = spec.thinking ?? preset?.thinking;
		const spawnAllowlist = depth < (this.config.maxDepth ?? 2) ? [...(preset?.spawnAgents ?? [])] : [];
		const role = buildRole(spec, preset);
		const preparedFiles = prepareFiles(ctx.cwd, spec.files, this.resultStore);
		const summary: RunSummary = {
			id: makeId(),
			name: sanitizeName(spec.name, preset?.name ?? "agent"),
			agent: spec.agent ?? (preset && preset.source !== "template" ? preset.name : undefined),
			template:
				spec.template ??
				(!spec.agent && preset?.source === "template" ? (preset.name as TemplateName) : undefined),
			role,
			task: spec.task.trim(),
			context: spec.context.trim(),
			access,
			tools,
			fork: Boolean(spec.fork),
			background: Boolean(spec.background),
			status: "queued",
			createdAt: Date.now(),
			usage: emptyUsage(),
			warnings: [...definitions.warnings],
			files: [],
			depth,
			parentRunId: parentRun?.summary.id,
			parentName: parentRun?.summary.name,
			model: model ? modelRef(model) : undefined,
			thinking,
		};

		const run: Run = {
			summary,
			preamble: "",
			taskPrompt: "",
			cwd: ctx.cwd,
			projectTrusted: ctx.isProjectTrusted(),
			parentModel: ctx.model,
			parentThinkingLevel: ctx.thinkingLevel ?? "off",
			model,
			thinkingLevel: thinking,
			scopedModels: [...(ctx.scopedModels ?? [])],
			forkMessages: [],
			limits: resolveLimits(spec, this.config),
			done: false,
			waiters: [],
			slotHeld: false,
			pendingSteers: [],
			depth,
			parentRunId: parentRun?.summary.id,
			spawnAllowlist,
		};
		const contextWindow = model?.contextWindow ?? ctx.model?.contextWindow;
		if (contextWindow) summary.contextWindow = contextWindow;
		run.preamble = buildPreamble(summary, summary.role, spawnAllowlist);
		const filesBlock = preparedFiles.length > 0 ? renderFilesBlock(preparedFiles) : undefined;
		run.taskPrompt = buildTaskPrompt(summary.task, summary.context, filesBlock);

		if (spec.fork) {
			let forkMessages = buildForkMessages(ctx.sessionManager.buildSessionProjection().messages);
			const promptTokens = estimateTokens(run.preamble) + estimateTokens(run.taskPrompt);
			const cap = this.config.forkMaxTokens;
			let totalTokens = promptTokens + estimateMessageTokens(forkMessages);
			if (totalTokens > cap) {
				const slimmed = slimForkMessages(forkMessages, Math.max(0, cap - promptTokens));
				if (slimmed.slimmed > 0) {
					forkMessages = slimmed.messages;
					summary.warnings.push(
						`Fork context was slimmed: ${slimmed.slimmed} older tool result${slimmed.slimmed === 1 ? "" : "s"} replaced to fit forkMaxTokens.`,
					);
					totalTokens = promptTokens + estimateMessageTokens(forkMessages);
				}
			}
			checkForkCap(totalTokens, cap);
			run.forkMessages = forkMessages;
		}
		return run;
	}

	private failedRun(spec: TaskSpec, error: string, parentRun?: Run, depth = 1): Run {
		const preset = spec.template ? TEMPLATES[spec.template] : undefined;
		const summary: RunSummary = {
			id: makeId(),
			name: sanitizeName(spec.name, spec.agent ?? spec.template ?? "agent"),
			agent: spec.agent,
			template: spec.template,
			role: spec.role?.trim() || preset?.role || "",
			task: spec.task?.trim() || "",
			context: spec.context?.trim() || "",
			access: spec.access ?? preset?.access ?? "read",
			tools: spec.tools ? [...spec.tools] : [],
			fork: Boolean(spec.fork),
			background: Boolean(spec.background),
			status: "failed",
			createdAt: Date.now(),
			endedAt: Date.now(),
			usage: emptyUsage(),
			error,
			warnings: [],
			files: [],
			depth,
			parentRunId: parentRun?.summary.id,
			parentName: parentRun?.summary.name,
			model: spec.model,
			thinking: spec.thinking,
		};
		return {
			summary,
			preamble: "",
			taskPrompt: "",
			cwd: "",
			projectTrusted: false,
			parentThinkingLevel: "off",
			scopedModels: [],
			forkMessages: [],
			limits: { maxTurns: this.config.maxTurns, maxDurationMs: this.config.maxDurationMs },
			done: true,
			waiters: [],
			slotHeld: false,
			pendingSteers: [],
			depth,
			parentRunId: parentRun?.summary.id,
			spawnAllowlist: [],
		};
	}

	private async startRun(
		run: Run,
		onUpdate: UpdateCallback | undefined,
		signal: AbortSignal | undefined,
	): Promise<void> {
		if (run.done || run.summary.status === "cancelled" || run.summary.status === "failed") return;
		if (signal?.aborted) {
			run.abortReason = "aborted";
			this.completeRun(run, "aborted", "Parent aborted before the subagent started.");
			return;
		}

		const abortHandler = () => {
			this.stopRun(run, "aborted");
		};
		signal?.addEventListener("abort", abortHandler, { once: true });

		let writeAcquired = false;
		let slotAcquired = false;
		try {
			writeAcquired = await this.acquireWrite(run);
			if (!writeAcquired || run.done || this.disposed) return;
			if (signal?.aborted || run.abortReason) {
				run.abortReason = "aborted";
				this.completeRun(run, "aborted", "Parent aborted before the subagent started.");
				return;
			}
			slotAcquired = await this.acquire(run);
			if (!slotAcquired || run.done || this.disposed) return;
			if (signal?.aborted || run.abortReason) {
				run.abortReason = "aborted";
				this.completeRun(run, "aborted", "Parent aborted before the subagent started.");
				return;
			}
			run.summary.status = "running";
			run.summary.startedAt ??= Date.now();
			run.summary.endedAt = undefined;
			run.summary.error = undefined;
			run.lastEventAt = Date.now();
			this.updateWidget();

			const session = await this.createSessionWithStartup(run);
			if (!session) return;
			if (this.disposed || run.done) {
				session.dispose();
				return;
			}
			if (signal?.aborted || run.abortReason) {
				run.abortReason = "aborted";
				this.completeRun(run, "aborted", "Parent aborted before the subagent started.");
				session.dispose();
				return;
			}
			run.session = session;
			run.unsubscribe = session.subscribe((event) => this.handleChildEvent(run, event, onUpdate));
			if (run.done) {
				try {
					session.dispose();
				} catch {
					// ignore
				}
				run.unsubscribe = undefined;
				run.session = undefined;
				return;
			}
			this.armLimits(run);
			await this.runPrompt(run, run.taskPrompt);
		} catch (error) {
			if (!run.done) {
				this.completeRun(
					run,
					abortStatus(run),
					error instanceof Error ? error.message : String(error),
				);
			}
		} finally {
			signal?.removeEventListener("abort", abortHandler);
			if (slotAcquired) this.release(run);
			if (writeAcquired) this.releaseWrite(run);
			this.updateWidget();
		}
	}

	private async createSessionWithStartup(run: Run): Promise<AgentSession | undefined> {
		let settled = false;
		let timedOut = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let rejectStartup: ((error: Error) => void) | undefined;
		const stopped = new Promise<never>((_, reject) => {
			rejectStartup = reject;
		});
		run.startupReject = (error) => rejectStartup?.(error);
		const timeout = new Promise<never>((_, reject) => {
			const startupTimeoutMs = this.config.startupTimeoutMs ?? 30_000;
			timer = setTimeout(() => {
				timedOut = true;
				reject(new Error(`Child startup timed out after ${formatDuration(startupTimeoutMs)}.`));
			}, startupTimeoutMs);
			timer.unref?.();
		});

		const creating = this.createSession(run);
		creating
			.then((session) => {
				if (settled || timedOut || run.done || run.abortReason || this.disposed) {
					try {
						session.dispose();
					} catch {
						// ignore
					}
				}
			})
			.catch(() => {});

		try {
			const session = await Promise.race([creating, stopped, timeout]);
			settled = true;
			return session;
		} catch (error) {
			settled = true;
			if (!run.done) {
				const message = error instanceof Error ? error.message : String(error);
				if (run.abortReason) this.completeRun(run, abortStatus(run), run.abortMessage ?? message);
				else if (/^Child startup timed out/.test(message)) this.completeRun(run, "timeout", message);
				else this.completeRun(run, "failed", message);
			}
			return undefined;
		} finally {
			if (timer) clearTimeout(timer);
			run.startupReject = undefined;
		}
	}

	private async resumeRun(run: Run, message: string): Promise<void> {
		run.done = false;
		run.abortReason = undefined;
		run.abortMessage = undefined;
		this.pendingCompletions.delete(run.summary.id);
		run.summary.status = "queued";
		run.summary.endedAt = undefined;
		run.summary.error = undefined;
		run.summary.stalled = false;
		run.summary.lastActivity = "resuming";
		this.updateWidget();
		let writeAcquired = false;
		let slotAcquired = false;
		try {
			writeAcquired = await this.acquireWrite(run);
			if (!writeAcquired || run.done || this.disposed) return;
			slotAcquired = await this.acquire(run);
			if (!slotAcquired || run.done || this.disposed) return;
			run.summary.status = "running";
			run.summary.startedAt ??= Date.now();
			run.lastEventAt = Date.now();
			this.updateWidget();
			this.armLimits(run);
			await this.runPrompt(run, message);
		} catch (error) {
			if (!run.done) {
				this.completeRun(
					run,
					abortStatus(run),
					error instanceof Error ? error.message : String(error),
				);
			}
		} finally {
			this.clearTimer(run);
			if (slotAcquired) this.release(run);
			if (writeAcquired) this.releaseWrite(run);
			this.updateWidget();
		}
	}

	private resetTurn(run: Run): void {
		run.lastAssistant = undefined;
		// Each prompt reports only text produced during that prompt.
		run.summary.output = undefined;
		run.turnStartedAt = Date.now();
		run.turnCount = 0;
		run.wrapUpRequested = false;
	}

	private async runPrompt(run: Run, text: string): Promise<void> {
		const session = run.session;
		if (!session) throw new Error("Subagent session is not ready.");
		this.resetTurn(run);
		const pending = run.pendingSteers.splice(0);
		const promptText =
			pending.length > 0
				? `${text}\n\n<additional_instructions>\n${pending.join("\n---\n")}\n</additional_instructions>`
				: text;
		// Child tasks and control messages are data, not extension commands.
		await session.prompt(promptText, { expandPromptTemplates: false });
		await session.waitForIdle();
		if (run.done) return;

		const last = run.lastAssistant;
		if (run.abortReason) {
			this.completeRun(run, run.abortReason as RunStatus, run.abortMessage);
		} else if (last?.stopReason === "error") {
			this.completeRun(run, "failed", last.errorMessage || "The child model returned an error.");
		} else if (last?.stopReason === "aborted") {
			this.completeRun(run, "aborted", "Subagent was aborted.");
		} else if (!last) {
			this.completeRun(run, "failed", "Child produced no assistant response.");
		} else {
			if (last.stopReason === "length") {
				const warning = "Child stopped at its output limit; the result may be incomplete.";
				if (!run.summary.warnings.includes(warning)) run.summary.warnings.push(warning);
			}
			this.completeRun(run, "completed");
		}
	}

	private handleChildEvent(run: Run, event: AgentSessionEvent, onUpdate?: UpdateCallback): void {
		if (this.disposed) return;
		run.lastEventAt = Date.now();
		if (run.summary.stalled) {
			run.summary.stalled = false;
			run.summary.lastActivity = `${event.type} resumed`;
		}
		if (event.type === "message_end") {
			const message = event.message;
			if (message.role === "assistant") {
				run.lastAssistant = message;
				addUsage(run.summary.usage, message);
				run.summary.output = messageText(message) || run.summary.output;
				run.summary.model = message.model || run.summary.model;
				const contextWindow = run.session?.model?.contextWindow;
				if (contextWindow) run.summary.contextWindow = contextWindow;
				run.summary.lastActivity = oneLine(messageText(message) || "thinking", 100);
			}
			this.emitUpdate(run, onUpdate);
			this.scheduleWidgetUpdate();
			return;
		}
		if (event.type === "turn_end") {
			run.turnCount = (run.turnCount ?? 0) + 1;
			run.summary.usage.turns += 1;
			const { maxTurns } = run.limits;
			const softAt = Math.max(1, Math.floor(maxTurns * 0.8));
			if (softAt < maxTurns && run.turnCount >= softAt) {
				this.requestWrapUp(run, `${maxTurns - run.turnCount} model step${maxTurns - run.turnCount === 1 ? "" : "s"} left`);
			}
			this.checkContextWindow(run);
			if (run.turnCount >= maxTurns) {
				this.stopRun(
					run,
					"limit",
					`Stopped after ${maxTurns} turns at the step limit; the report may be incomplete.`,
				);
			}
			this.emitUpdate(run, onUpdate);
			this.scheduleWidgetUpdate();
			return;
		}
		if (event.type === "compaction_start") {
			run.summary.lastActivity = `compacting (${event.reason})`;
			this.emitUpdate(run, onUpdate);
			this.scheduleWidgetUpdate();
			return;
		}
		if (event.type === "compaction_end") {
			if (event.errorMessage) {
				const warning = `Compaction failed (${event.reason}): ${event.errorMessage}`;
				if (!run.summary.warnings.includes(warning)) run.summary.warnings.push(warning);
			} else if (event.reason === "overflow") {
				const warning = "Context overflow triggered compaction; recovery was allowed.";
				if (!run.summary.warnings.includes(warning)) run.summary.warnings.push(warning);
			}
			run.summary.lastActivity = event.aborted
				? `compaction ${event.reason} cancelled`
				: `compaction ${event.reason} complete`;
			this.emitUpdate(run, onUpdate);
			this.scheduleWidgetUpdate();
			return;
		}
		if (event.type === "tool_execution_start") {
			const args = (event.args ?? {}) as Record<string, unknown>;
			run.summary.lastActivity = formatToolCall(event.toolName, args);
			if (event.toolName === "edit" || event.toolName === "write") {
				const file = args.file_path ?? args.path;
				if (typeof file === "string" && !run.summary.files.includes(file)) {
					run.summary.files.push(file);
				}
			}
			this.emitUpdate(run, onUpdate);
			this.scheduleWidgetUpdate();
			return;
		}
		if (event.type === "tool_execution_end") {
			if (event.isError) run.summary.lastActivity = `${run.summary.lastActivity ?? event.toolName} (error)`;
			this.emitUpdate(run, onUpdate);
			this.scheduleWidgetUpdate();
			return;
		}
		if (event.type === "agent_settled") {
			this.scheduleWidgetUpdate();
		}
	}

	/** Soft context-window wrap-up at ~80% (C2), once per prompt. */
	private checkContextWindow(run: Run): void {
		if (run.done || run.abortReason || run.retired || run.wrapUpRequested) return;
		let tokens: number | undefined;
		let contextWindow: number | undefined;
		let percent: number | undefined;
		try {
			const usage = run.session?.getContextUsage?.();
			if (usage && typeof usage.tokens === "number" && usage.contextWindow > 0) {
				tokens = usage.tokens;
				contextWindow = usage.contextWindow;
				percent = typeof usage.percent === "number" ? usage.percent : (tokens / contextWindow) * 100;
			}
		} catch {
			// Fall back to message usage below.
		}
		if (tokens === undefined || contextWindow === undefined) {
			tokens = run.summary.usage.contextTokens;
			contextWindow =
				run.session?.model?.contextWindow ??
				run.model?.contextWindow ??
				run.parentModel?.contextWindow;
			if (tokens > 0 && contextWindow && contextWindow > 0) {
				percent = (tokens / contextWindow) * 100;
			}
		}
		if (contextWindow && contextWindow > 0) run.summary.contextWindow = contextWindow;
		if (!tokens || !contextWindow || percent === undefined) return;
		const rounded = Math.round(percent);
		if (percent >= 80) {
			this.requestWrapUp(run, `context window nearly full (${rounded}%)`);
		}
	}

	private emitUpdate(run: Run, onUpdate: UpdateCallback | undefined): void {
		if (!onUpdate || run.done) return;
		const runs = [...this.runs.values()].filter((item) => item.summary.createdAt >= run.summary.createdAt);
		onUpdate({
			content: [{ type: "text", text: this.renderSpawnContent(runs, true) }],
			details: this.details(runs, false),
		});
	}

	/** Ask a child that is near a limit to stop investigating and report now. */
	private requestWrapUp(run: Run, note: string): void {
		if (run.done || run.abortReason || run.retired || run.wrapUpRequested || run.question) return;
		run.wrapUpRequested = true;
		const message =
			`You are approaching the run limit (${note}). ` +
			"Stop investigating now and write your final report from what you already have. " +
			"Do not start new tool calls unless they are required to state a result.";
		const session = run.session;
		if (!session) return;
		try {
			void Promise.resolve(
				session.sendUserMessage(message, {
					deliverAs: "steer",
					expandPromptTemplates: false,
				}),
			).catch(() => {});
		} catch {
			// The session may have gone away between the event and the steer.
		}
	}

	/**
	 * Record the first reason a run must stop and abort the child.
	 * First reason wins so a limit or timeout cannot overwrite a user cancel.
	 */
	private stopRun(run: Run, reason: "aborted" | "cancelled" | "timeout" | "limit", message?: string): void {
		if (run.done || run.abortReason) return;
		run.abortReason = reason;
		run.abortMessage = message;
		dropWaitingWaiters(run);
		this.rejectQuestion(run, new Error(message ?? `Subagent ${reason}.`));
		const writeCancel = run.writeCancel;
		run.writeCancel = undefined;
		writeCancel?.();
		const startupReject = run.startupReject;
		run.startupReject = undefined;
		startupReject?.(new Error(message ?? `Subagent ${reason}.`));
		const session = run.session;
		if (!session) {
			// Still queued for a slot/writer lock, or creating its session. Nothing
			// will call completeRun later, so settle it now and release the waiters.
			this.cancelQueued(run);
			this.completeRun(run, reason, message);
			return;
		}
		try {
			void Promise.resolve(session.abort()).catch(() => {});
		} catch {
			// ignore
		}
	}

	private armLimits(run: Run): void {
		this.clearTimer(run);
		const { maxDurationMs } = run.limits;
		const softDelay = Math.max(1, Math.floor(maxDurationMs * 0.8));
		if (softDelay < maxDurationMs) {
			run.softTimer = setTimeout(() => {
				run.softTimer = undefined;
				if (run.done || run.abortReason) return;
				this.requestWrapUp(run, `${formatDuration(maxDurationMs - softDelay)} of wall-clock budget left`);
			}, softDelay);
			run.softTimer.unref?.();
		}
		run.timer = setTimeout(() => {
			if (run.done) return;
			this.stopRun(run, "timeout", `Timed out after ${formatDuration(maxDurationMs)}.`);
		}, maxDurationMs);
		run.timer.unref?.();
	}

	private clearTimer(run: Run): void {
		if (run.timer) {
			clearTimeout(run.timer);
			run.timer = undefined;
		}
		if (run.softTimer) {
			clearTimeout(run.softTimer);
			run.softTimer = undefined;
		}
	}

	private writeLockHeldByAncestor(run: Run): Run | undefined {
		let parentId = run.summary.parentRunId;
		while (parentId) {
			const parent = this.runs.get(parentId);
			if (!parent) return undefined;
			if (parent.writeRelease) return parent;
			parentId = parent.summary.parentRunId;
		}
		return undefined;
	}

	private async acquireWrite(run: Run): Promise<boolean> {
		if (!isWriter(run)) return true;
		// A nested foreground writer runs while its ancestor is blocked in the
		// spawn tool. Its ancestor already excludes unrelated writers, but two
		// sibling writers under the same ancestor still need their own queue.
		// A background writer never inherits: its parent can finish first.
		const ancestor = run.summary.background ? undefined : this.writeLockHeldByAncestor(run);
		if (ancestor) return await this.acquireSubtreeWrite(run, ancestor);

		if (!this.writeOwner) {
			this.grantGlobalWrite(run);
			return true;
		}
		return await new Promise<boolean>((resolve) => {
			const entry = { run, resolve };
			this.writeQueue.push(entry);
			run.writeCancel = () => this.cancelWriteEntry(this.writeQueue, entry);
		});
	}

	private async acquireSubtreeWrite(run: Run, ancestor: Run): Promise<boolean> {
		const key = ancestor.summary.id;
		if (!this.subtreeWriteOwners.has(key)) {
			this.grantSubtreeWrite(run, key);
			return true;
		}
		return await new Promise<boolean>((resolve) => {
			const entry = { run, resolve };
			const queue = this.subtreeWriteQueues.get(key) ?? [];
			queue.push(entry);
			this.subtreeWriteQueues.set(key, queue);
			run.writeCancel = () => this.cancelWriteEntry(queue, entry, key);
		});
	}

	private cancelWriteEntry(
		queue: Array<{ run: Run; resolve: (acquired: boolean) => void }>,
		entry: { run: Run; resolve: (acquired: boolean) => void },
		key?: string,
	): void {
		const index = queue.indexOf(entry);
		if (index < 0) return;
		queue.splice(index, 1);
		entry.run.writeCancel = undefined;
		entry.resolve(false);
		if (key && queue.length === 0) this.subtreeWriteQueues.delete(key);
	}

	private grantGlobalWrite(run: Run): void {
		this.writeOwner = run;
		run.writeRelease = () => this.releaseGlobalWrite(run);
		run.writeCancel = undefined;
	}

	private grantSubtreeWrite(run: Run, key: string): void {
		this.subtreeWriteOwners.set(key, run);
		run.writeRelease = () => this.releaseSubtreeWrite(run, key);
		run.writeCancel = undefined;
	}

	private skippedWriter(run: Run): boolean {
		return (
			this.disposed ||
			run.done ||
			Boolean(run.abortReason) ||
			run.summary.status === "cancelled"
		);
	}

	private releaseGlobalWrite(run: Run): void {
		if (this.writeOwner !== run) return;
		this.writeOwner = undefined;
		while (this.writeQueue.length > 0) {
			const entry = this.writeQueue.shift()!;
			if (this.skippedWriter(entry.run)) {
				entry.run.writeCancel = undefined;
				entry.resolve(false);
				continue;
			}
			this.grantGlobalWrite(entry.run);
			entry.resolve(true);
			return;
		}
	}

	private releaseSubtreeWrite(run: Run, key: string): void {
		if (this.subtreeWriteOwners.get(key) !== run) return;
		this.subtreeWriteOwners.delete(key);
		const queue = this.subtreeWriteQueues.get(key);
		while (queue && queue.length > 0) {
			const entry = queue.shift()!;
			if (this.skippedWriter(entry.run)) {
				entry.run.writeCancel = undefined;
				entry.resolve(false);
				continue;
			}
			this.grantSubtreeWrite(entry.run, key);
			entry.resolve(true);
			if (queue.length === 0) this.subtreeWriteQueues.delete(key);
			return;
		}
		this.subtreeWriteQueues.delete(key);
	}

	private releaseWrite(run: Run): void {
		const release = run.writeRelease;
		run.writeRelease = undefined;
		release?.();
	}

	private slotHeldByAncestor(run: Run): Run | undefined {
		let parentId = run.summary.parentRunId;
		while (parentId) {
			const parent = this.runs.get(parentId);
			if (!parent) return undefined;
			if (parent.slotHeld) return parent;
			parentId = parent.summary.parentRunId;
		}
		return undefined;
	}

	private async acquire(run: Run): Promise<boolean> {
		if (run.done || run.summary.status === "cancelled") return false;
		if (this.active.size < this.config.maxConcurrent) {
			this.active.add(run);
			run.slotHeld = true;
			return true;
		}
		if (!run.summary.background) {
			// A foreground parent is blocked in the spawn tool while its child runs,
			// so the child can use the parent's slot instead of deadlocking the batch.
			const ancestor = this.slotHeldByAncestor(run);
			if (ancestor) {
				run.slotBorrowedFrom = ancestor.summary.id;
				return true;
			}
		}
		run.summary.status = "queued";
		this.updateWidget();
		return new Promise<boolean>((resolve) => {
			run.startWaiter = resolve;
			this.queue.push(run);
		});
	}

	private release(run: Run): void {
		if (run.slotBorrowedFrom) {
			run.slotBorrowedFrom = undefined;
			return;
		}
		if (!run.slotHeld) return;
		run.slotHeld = false;
		this.active.delete(run);
		let next = this.queue.shift();
		while (next && (next.summary.status === "cancelled" || next.done)) {
			const waiter = next.startWaiter;
			next.startWaiter = undefined;
			waiter?.(false);
			next = this.queue.shift();
		}
		if (next) {
			next.slotHeld = true;
			this.active.add(next);
			const waiter = next.startWaiter;
			next.startWaiter = undefined;
			waiter?.(true);
		}
	}

	private cancelQueued(run: Run): void {
		const index = this.queue.indexOf(run);
		if (index >= 0) this.queue.splice(index, 1);
		const waiter = run.startWaiter;
		run.startWaiter = undefined;
		waiter?.(false);
	}

	private stopDescendantRuns(parent: Run, status: RunStatus, error?: string): void {
		if (status === "completed") return;
		const reason: "aborted" | "cancelled" | "timeout" | "limit" =
			status === "aborted" || status === "cancelled" || status === "timeout" || status === "limit"
				? status
				: "cancelled";
		const message =
			reason === status && error
				? error
				: `Parent subagent ${parent.summary.name} [${parent.summary.id}] ended with status ${status}; stopped.`;
		const children = [...this.runs.values()].filter(
			(child) => child.parentRunId === parent.summary.id && !child.done && isActive(child),
		);
		for (const child of children) {
			child.suppressCompletion = true;
			this.stopRun(child, reason, message);
			this.stopDescendantRuns(child, status, error);
		}
	}

	private completeRun(run: Run, status: RunStatus, error?: string): void {
		if (run.done) return;
		run.done = true;
		run.summary.status = status;
		run.summary.endedAt = Date.now();
		run.summary.stalled = false;
		if (run.summary.output === undefined) {
			run.summary.output = run.lastAssistant ? messageText(run.lastAssistant) : "";
		}
		if (error) run.summary.error = error;
		// A failed resume keeps the report from before the resume started. Do this
		// before queueCompletion so a TUI notification carries the old report too.
		if (isFailure(run) && run.resumePreviousOutput !== undefined) {
			run.summary.output = run.resumePreviousOutput;
		}
		run.resumePreviousOutput = undefined;
		const finalContextWindow =
			run.summary.contextWindow ??
			run.session?.model?.contextWindow ??
			run.model?.contextWindow ??
			run.parentModel?.contextWindow;
		if (finalContextWindow) run.summary.contextWindow = finalContextWindow;
		try {
			const s = run.summary;
			const artifact = this.resultStore.record(
				{
					runId: s.id,
					name: s.name,
					agent: s.agent,
					template: s.template,
					status: s.status,
					task: s.task,
					context: s.context,
					output: s.output ?? "",
					error: s.error,
					files: [...s.files],
					usage: { ...s.usage },
					model: s.model,
					createdAt: s.createdAt,
					startedAt: s.startedAt,
					endedAt: s.endedAt ?? Date.now(),
					cwd: run.cwd,
					parentRunId: s.parentRunId,
					parentName: s.parentName,
					depth: s.depth,
					access: s.access,
					tools: [...s.tools],
					warnings: [...s.warnings],
					retired: Boolean(s.retired || run.retired),
				},
				this.config.retainedResults ?? 100,
			);
			s.resultRef = artifact.ref;
		} catch (persistError) {
			run.summary.warnings.push(
				`Could not persist result: ${persistError instanceof Error ? persistError.message : String(persistError)}`,
			);
		}
		if (isFailure(run)) this.stopDescendantRuns(run, status, error);
		dropWaitingWaiters(run);
		this.rejectQuestion(run, new Error(error ?? "Subagent finished."));
		const writeCancel = run.writeCancel;
		run.writeCancel = undefined;
		writeCancel?.();
		this.clearTimer(run);
		const waiters = run.waiters.splice(0);
		for (const waiter of waiters) waiter();
		const shouldNotify =
			(run.summary.background || run.notifyOnComplete) &&
			!run.suppressCompletion &&
			run.summary.status !== "cancelled" &&
			(!run.collected || run.forceCompletionNotify === true) &&
			!this.disposed;
		run.suppressCompletion = false;
		run.notifyOnComplete = false;
		run.forceCompletionNotify = false;
		if (shouldNotify) this.queueCompletion(run);
		this.retainRuns();
		this.updateWidget();
	}

	private queueCompletion(run: Run): void {
		const id = run.summary.id;
		const existing = this.pendingCompletions.get(id);
		if (existing?.timer) clearTimeout(existing.timer);
		const pending = { summary: cloneSummary(run), attempts: 0, timer: undefined as ReturnType<typeof setTimeout> | undefined };
		this.pendingCompletions.set(id, pending);
		pending.timer = setTimeout(() => {
			pending.timer = undefined;
			void this.flushCompletion(id);
		}, 300);
		pending.timer.unref?.();
	}

	private async flushCompletion(id: string): Promise<void> {
		const pending = this.pendingCompletions.get(id);
		if (!pending || this.disposed) return;
		const delivered = await this.notifyParent(pending.summary);
		if (this.pendingCompletions.get(id) !== pending) return;
		if (delivered || this.disposed) {
			this.pendingCompletions.delete(id);
			return;
		}
		pending.attempts += 1;
		const backoff = Math.min(30_000, 1_000 * 2 ** Math.min(pending.attempts, 5));
		pending.timer = setTimeout(() => {
			pending.timer = undefined;
			void this.flushCompletion(id);
		}, backoff);
		pending.timer.unref?.();
	}

	private async flushPendingCompletions(): Promise<void> {
		for (const id of [...this.pendingCompletions.keys()]) {
			await this.flushCompletion(id);
		}
	}

	private retainRuns(): void {
		const cap = this.config.retainedSessions ?? 20;
		const done = [...this.runs.values()].filter((run) => run.done && !isActive(run));
		// Pending completions and uncollected background results are pinned; the cap
		// may be exceeded rather than losing a result the parent has not collected.
		const isPinned = (run: Run) =>
			this.pendingCompletions.has(run.summary.id) ||
			(run.summary.background && !run.collected);
		const evictable = done
			.filter((run) => !isPinned(run))
			.sort((a, b) => {
				const priority = (run: Run) =>
					(run.collected && !run.summary.background) || isFailure(run) ? 0 : run.summary.background ? 1 : 2;
				const diff = priority(a) - priority(b);
				if (diff !== 0) return diff;
				return (a.summary.endedAt ?? a.summary.createdAt) - (b.summary.endedAt ?? b.summary.createdAt);
			});
		while (done.length > cap && evictable.length > 0) {
			const run = evictable.shift()!;
			const index = done.indexOf(run);
			if (index >= 0) done.splice(index, 1);
			run.collected = true;
			try {
				run.unsubscribe?.();
				run.session?.dispose();
			} catch {
				// ignore
			}
			this.runs.delete(run.summary.id);
		}
	}

	private requireRun(id: string | undefined, callerRun?: Run): Run {
		if (!id) throw new Error("This action requires an id.");
		const run = this.runs.get(id);
		if (!run) throw new Error(`Unknown subagent: ${id}`);
		if (callerRun && run.parentRunId !== callerRun.summary.id) {
			throw new Error(`Subagent ${id} is not a direct child of ${callerRun.summary.name}.`);
		}
		return run;
	}

	private async send(
		run: Run,
		message: string,
		_options: { notifyOnComplete?: boolean } = {},
	): Promise<SendOutcome> {
		if (run.question) {
			run.collected = true;
			this.answerQuestion(run, message);
			return {
				text: `Answered ${run.summary.name} [${run.summary.id}]: ${message}`,
				isError: false,
			};
		}
		if (run.done) {
			return {
				text:
					`Subagent ${run.summary.name} [${run.summary.id}] is ${run.summary.status}. ` +
					`Use subagent_control({ action: "resume", id: "${run.summary.id}", message }) to continue the session.`,
				isError: true,
			};
		}
		if (run.resumePromise) {
			return {
				text: `Subagent ${run.summary.name} [${run.summary.id}] is already resuming; wait for it to finish.`,
				isError: true,
			};
		}
		if (!run.session) {
			if (run.summary.status === "queued" || run.summary.status === "running") {
				run.collected = true;
				run.pendingSteers.push(message);
				this.scheduleWidgetUpdate();
				return {
					text: `Message queued for ${run.summary.name} [${run.summary.id}] when the session starts.`,
					isError: false,
				};
			}
			return {
				text:
					`Subagent ${run.summary.id} has no live session. ` +
					`Start a fresh subagent with a handoff instead.`,
				isError: true,
			};
		}
		// sendUserMessage defaults to no template expansion; be explicit because steering
		// messages are arbitrary text and must not run extension commands or templates.
		await run.session.sendUserMessage(message, {
			deliverAs: "steer",
			expandPromptTemplates: false,
		});
		run.collected = true;
		this.scheduleWidgetUpdate();
		return {
			text: `Message queued for ${run.summary.name} [${run.summary.id}] at its next turn boundary.`,
			isError: false,
		};
	}

	private async resumeCompleted(
		run: Run,
		message: string,
		options: { notifyOnComplete?: boolean } = {},
	): Promise<SendOutcome> {
		if (run.retired || run.summary.retired) {
			throw new Error(
				`Subagent ${run.summary.name} [${run.summary.id}] is retired after context compaction. Start a fresh subagent with a handoff instead.`,
			);
		}
		if (!run.session) {
			throw new Error(
				`Subagent ${run.summary.id} has no live session. Start a fresh subagent with a handoff instead.`,
			);
		}
		if (run.resumePromise) {
			return {
				text: `Subagent ${run.summary.name} [${run.summary.id}] is already resuming; wait for it to finish.`,
				isError: true,
			};
		}
		const previousOutput = run.summary.output ?? runOutput(run);
		this.pendingCompletions.delete(run.summary.id);
		run.notifyOnComplete = options.notifyOnComplete ?? false;
		run.forceCompletionNotify = options.notifyOnComplete === true;
		run.suppressCompletion = options.notifyOnComplete !== true;
		run.resumePreviousOutput = previousOutput;
		// The caller collects the resumed report (or, for TUI resume, receives the
		// completion notification).
		run.collected = true;
		const resumePromise = this.resumeRun(run, message);
		run.resumePromise = resumePromise;
		try {
			await resumePromise;
		} catch (error) {
			if (!run.done) {
				this.completeRun(run, "failed", error instanceof Error ? error.message : String(error));
			}
		} finally {
			if (run.resumePromise === resumePromise) run.resumePromise = undefined;
		}

		if (isFailure(run)) {
			run.summary.output = previousOutput;
			return {
				text: `Resume of ${run.summary.name} [${run.summary.id}] ${run.summary.status}${run.summary.error ? `: ${run.summary.error}` : "."}`,
				isError: true,
			};
		}
		return {
			text: `Resumed ${run.summary.name} [${run.summary.id}] · ${run.summary.status}.`,
			isError: false,
		};
	}

	private async cancel(run: Run): Promise<void> {
		if (run.summary.status === "queued") {
			run.abortReason = "cancelled";
			this.cancelQueued(run);
			this.completeRun(run, "cancelled", "Cancelled before starting.");
			return;
		}
		if (run.summary.status === "running" || run.summary.status === "waiting") {
			run.abortReason = "cancelled";
			this.rejectQuestion(run, new Error("Cancelled by request."));
			const startupReject = run.startupReject;
			run.startupReject = undefined;
			startupReject?.(new Error("Cancelled by request."));
			try {
				await run.session?.abort();
			} catch {
				// ignore
			}
			this.completeRun(run, "cancelled", "Cancelled by request.");
		}
	}

	private waitForRun(run: Run, signal: AbortSignal | undefined): Promise<"done" | "aborted"> {
		if (run.done) {
			run.collected = true;
			this.pendingCompletions.delete(run.summary.id);
			return Promise.resolve("done");
		}
		if (signal?.aborted) return Promise.resolve("aborted");
		return new Promise((resolve) => {
			let settled = false;
			const finish = (result: "done" | "aborted") => {
				if (settled) return;
				settled = true;
				signal?.removeEventListener("abort", onAbort);
				run.waiters = run.waiters.filter((waiter) => waiter !== onDone);
				resolve(result);
			};
			const onDone = () => {
				run.collected = true;
				this.pendingCompletions.delete(run.summary.id);
				finish("done");
			};
			const onAbort = () => finish("aborted");
			run.waiters.push(onDone);
			signal?.addEventListener("abort", onAbort, { once: true });
		});
	}

	/** Pause a child on a blocking question delivered to the root orchestrator. */
	async askParent(run: Run, question: string, signal?: AbortSignal): Promise<string> {
		if (run.done) throw new Error("This subagent is no longer running.");
		if (run.question) throw new Error("A question is already pending for this subagent.");
		const text = question.trim();
		if (!text) throw new Error("ask_parent needs a non-empty question.");
		if (text.length > 8_000) throw new Error("ask_parent questions must be 8000 characters or fewer.");
		if (signal?.aborted) throw new Error("Question cancelled.");

		return await new Promise<string>((resolve, reject) => {
			const onAbort = () => this.rejectQuestion(run, new Error("Question cancelled."));
			const finish = (fn: () => void) => {
				signal?.removeEventListener("abort", onAbort);
				fn();
			};
			const pending = {
				id: makeId(),
				text,
				createdAt: Date.now(),
				resolve: (answer: string) => finish(() => resolve(answer)),
				reject: (error: Error) => finish(() => reject(error)),
				timer: undefined as ReturnType<typeof setTimeout> | undefined,
			};
			const questionTimeoutMs = this.config.questionTimeoutMs ?? 600_000;
			pending.timer = setTimeout(() => {
				pending.timer = undefined;
				this.rejectQuestion(run, new Error(`Question timed out after ${formatDuration(questionTimeoutMs)}.`));
			}, questionTimeoutMs);
			pending.timer.unref?.();
			run.question = pending;
			run.summary.question = text;
			run.summary.status = "waiting";
			run.summary.stalled = false;
			run.summary.lastActivity = "waiting for the orchestrator";
			run.lastEventAt = Date.now();
			signal?.addEventListener("abort", onAbort, { once: true });
			notifyWaitingWaiters(run);
			this.scheduleWidgetUpdate();
			void this.notifyQuestion(run);
		});
	}

	private answerQuestion(run: Run, answer: string): void {
		if (run.done) throw new Error("This subagent is no longer running.");
		if (!run.question) throw new Error(`Subagent ${run.summary.id} has no pending question.`);
		this.settleQuestion(run, answer);
	}

	private rejectQuestion(run: Run, error: Error): void {
		if (!run.question) return;
		this.settleQuestion(run, undefined, error);
	}

	private settleQuestion(run: Run, answer?: string, error?: Error): void {
		const question = run.question;
		if (!question) return;
		run.question = undefined;
		dropWaitingWaiters(run);
		if (question.timer) clearTimeout(question.timer);
		run.summary.question = undefined;
		run.summary.stalled = false;
		run.lastEventAt = Date.now();
		if (!run.done && run.summary.status === "waiting") run.summary.status = "running";
		run.summary.lastActivity = error ? `question failed: ${oneLine(error.message, 80)}` : "question answered";
		if (error) question.reject(error);
		else {
			run.lastAnsweredQuestion = { id: question.id, text: question.text, answer: answer ?? "" };
			question.resolve(answer ?? "");
		}
		this.scheduleWidgetUpdate();
	}

	private async notifyQuestion(run: Run): Promise<void> {
		const question = run.question;
		if (!question || this.disposed || run.done) return;
		if (run.question !== question) return;
		const details: QuestionDetails = {
			runId: run.summary.id,
			name: run.summary.name,
			question: question.text,
			depth: run.summary.depth,
			parentName: run.summary.parentName,
			status: run.summary.status,
		};
		const lineage = run.summary.parentName ? ` (child of ${run.summary.parentName})` : "";
		const content = `Subagent ${run.summary.name} [${run.summary.id}]${lineage} asks:\n\n${question.text}\n\nAnswer with subagent_control({ action: "answer", id: "${run.summary.id}", message: "..." }). If it was already answered, ignore this notification.`;
		try {
			void Promise.resolve(
				this.pi.sendMessage(
					{
						customType: "subagent-question",
						content,
						display: true,
						details,
					},
					{ triggerTurn: true, deliverAs: "followUp" },
				),
			).catch(() => {});
		} catch {
			// The question remains visible in list/wait; it times out if unanswered.
		}
	}

	private checkStalls(): void {
		if (this.disposed) return;
		const now = Date.now();
		let changed = false;
		for (const run of this.runs.values()) {
			if (run.summary.status !== "running" || run.done || run.question || run.summary.stalled) continue;
			const last = run.lastEventAt ?? run.summary.startedAt ?? run.summary.createdAt;
			if (now - last < (this.config.stallAfterMs ?? 120_000)) continue;
			run.summary.stalled = true;
			run.summary.lastActivity = `stalled · no events for ${formatDuration(now - last)}`;
			changed = true;
		}
		if (changed) this.updateWidget();
	}

	private details(runs: Run[], isError: boolean): SubagentDetails {
		return { runs: runs.map(cloneSummary), isError };
	}

	private filesLine(summary: RunSummary, prefix = ""): string | undefined {
		if (summary.files.length === 0) return undefined;
		return `${prefix}Files: ${truncateChars(summary.files.join(", "), 400, "Files")}`;
	}

	private usageLine(summary: RunSummary, prefix = ""): string | undefined {
		const usage = formatUsageStats(summary.usage, undefined, summary.contextWindow);
		if (!usage) return undefined;
		return `${prefix}Usage: ${truncateChars(usage, 240, "Usage")}`;
	}

	private spawnEntry(
		run: Run,
		partial: boolean,
	): { blocks: string[]; output?: string } {
		const s = run.summary;
		const kind = s.background ? "background" : "foreground";
		let header = `${statusIcon(s.status)} ${s.name} [${s.id}] · ${s.status} · ${kind} · ${s.access}`;
		if (s.tools.length > 0) header += ` · tools: ${s.tools.join(",")}`;
		if (s.depth > 1) header += ` · depth ${s.depth}${s.parentName ? ` · parent ${s.parentName}` : ""}`;
		if (s.fork) header += " · fork";
		if (s.stalled) header += " · stalled";
		if (s.retired || run.retired) header += " · retired";

		const blocks = [header];
		if (s.error) blocks.push(`Error: ${truncateChars(s.error, 500, "Error")}`);
		if (s.question) {
			blocks.push(`Question: ${truncateChars(s.question, 500, "Question")}`);
			blocks.push(`Answer with subagent_control({ action: "answer", id: "${s.id}", message: "..." }).`);
			blocks.push(`Then collect with subagent_control({ action: "wait", id: "${s.id}" }).`);
		}
		if (partial && isActive(run) && s.lastActivity) {
			blocks.push(`Last activity: ${truncateChars(s.lastActivity, 200, "Activity")}`);
		}
		if (s.warnings.length > 0) {
			blocks.push(`Warnings: ${truncateChars(s.warnings.join(" | "), 500, "Warnings")}`);
		}
		const filesLine = this.filesLine(s);
		if (filesLine) blocks.push(filesLine);
		const usageLine = this.usageLine(s);
		if (usageLine) blocks.push(usageLine);
		if (s.resultRef) blocks.push(`Result: ${s.resultRef}`);
		if ((s.background && isActive(run)) || (partial && isActive(run) && !s.background)) {
			blocks.push(`Use subagent_control({ action: "wait", id: "${s.id}" }) to collect the result.`);
		}

		let output: string | undefined;
		if (!partial || s.status === "completed" || isFailure(run)) {
			output = s.output || runOutput(run);
			if (!output && !isActive(run)) blocks.push("(no output)");
		}
		return { blocks, output };
	}

	private joinBudgeted(
		prefix: string[],
		entries: Array<{ blocks: string[]; output?: string }>,
		separator: string,
	): string {
		const combined = this.config.maxCombinedChars ?? 120_000;
		const baseBlocks = [...prefix, ...entries.flatMap((entry) => entry.blocks)];
		const base = baseBlocks.join(separator);
		const outputEntries = entries.filter((entry) => entry.output);
		const remaining = Math.max(
			0,
			combined -
				base.length -
				separator.length * Math.max(0, baseBlocks.length - 1) -
				200 -
				80 * outputEntries.length,
		);
		const bodyBudget = outputEntries.length
			? Math.max(
					40,
					Math.min(this.config.maxOutputChars ?? 30_000, Math.floor(remaining / outputEntries.length)),
				)
			: 0;

		const blocks = [...prefix];
		for (const entry of entries) {
			blocks.push(...entry.blocks);
			if (entry.output) {
				blocks.push(truncateChars(entry.output, bodyBudget, "Subagent output"));
			}
		}
		return blocks.join(separator);
	}

	private renderSpawnContent(runs: Run[], partial: boolean): string {
		if (runs.length === 0) return "No subagents.";
		const activeBackground = runs.filter((run) => run.summary.background && isActive(run));
		const waitingForeground = runs.filter(
			(run) => !run.summary.background && run.summary.status === "waiting",
		);
		const runningForeground = runs.filter(
			(run) => !run.summary.background && run.summary.status === "running",
		);
		const prefix: string[] = [];
		if (waitingForeground.length > 0) {
			const ids = waitingForeground.map((run) => `"${run.summary.id}"`).join(", ");
			prefix.push(
				`${waitingForeground.length} foreground subagent${waitingForeground.length === 1 ? "" : "s"} waiting for an answer (${ids}). ` +
					`Answer with subagent_control({ action: "answer", id, message }), then collect the report with subagent_control({ action: "wait", id }).`,
			);
			if (runningForeground.length > 0) {
				prefix.push(
					`${runningForeground.length} sibling foreground subagent${runningForeground.length === 1 ? "" : "s"} still running; use subagent_control wait to collect them or rely on their completion notifications.`,
				);
			}
		} else if (activeBackground.length > 0) {
			prefix.push(
				`${activeBackground.length} background subagent${activeBackground.length === 1 ? "" : "s"} running. They will send a completion message; use subagent_control wait/send/resume/cancel/list for control.`,
			);
		}
		return this.joinBudgeted(
			prefix,
			runs.map((run) => this.spawnEntry(run, partial)),
			"\n\n",
		);
	}

	private controlEntry(
		run: Run,
		action: string,
	): { blocks: string[]; output?: string } {
		const s = run.summary;
		const kind = s.background ? "bg" : "fg";
		let line = `${statusIcon(s.status)} ${s.name} [${s.id}] · ${s.status} · ${kind} · ${s.access}`;
		if (s.depth > 1) line += ` · depth ${s.depth}${s.parentName ? ` · parent ${s.parentName}` : ""}`;
		if (s.stalled) line += " · stalled";
		if (s.retired || run.retired) line += " · retired";
		if (s.lastActivity && isActive(run)) {
			line += ` · ${truncateChars(s.lastActivity, 200, "Activity")}`;
		}
		const blocks = [line];
		if (s.question) blocks.push(`  Question: ${truncateChars(s.question, 500, "Question")}`);
		const usage = formatUsageStats(s.usage, s.model, s.contextWindow);
		if (usage) blocks.push(`  Usage: ${truncateChars(usage, 200, "Usage")}`);
		const filesLine = this.filesLine(s, "  ");
		if (filesLine) blocks.push(filesLine);
		if (s.resultRef) blocks.push(`  Result: ${s.resultRef}`);
		if (action === "wait") {
			if (s.error) blocks.push(`  Error: ${truncateChars(s.error, 500, "Error")}`);
			const output = s.output;
			if (output) return { blocks, output };
			if (!s.error) blocks.push("  (no output)");
		} else if (s.error) {
			blocks.push(`  Error: ${truncateChars(s.error, 500, "Error")}`);
		}
		return { blocks };
	}

	private renderControlContent(action: string, runs: Run[]): string {
		if (runs.length === 0) return "No subagents.";
		const active = runs.filter(isActive).length;
		const prefix = [
			`${runs.length} subagent${runs.length === 1 ? "" : "s"}${active ? ` · ${active} active` : ""}.`,
		];
		return this.joinBudgeted(
			prefix,
			runs.map((run) => this.controlEntry(run, action)),
			"\n",
		);
	}

	private async notifyParent(s: RunSummary): Promise<boolean> {
		if (this.disposed) return false;
		const output =
			[s.error ? `Error: ${s.error}` : "", s.output ?? ""].filter(Boolean).join("\n\n") || "(no output)";
		const metadata: string[] = [];
		const filesLine = this.filesLine(s);
		if (filesLine) metadata.push(truncateChars(filesLine, 240, "Files"));
		const usageLine = this.usageLine(s);
		if (usageLine) metadata.push(truncateChars(usageLine, 180, "Usage"));
		if (s.resultRef) metadata.push(`Result: ${s.resultRef}`);
		const maxCompletion = this.config.maxCompletionChars ?? 8_000;
		const prefix = [
			`Subagent ${s.name} [${s.id}] ${s.status}.`,
			s.background ? "This was a background run." : "",
		].filter(Boolean);
		const instruction = `Use subagent_control({ action: "wait", id: "${s.id}" }) to retrieve it, or "resume" to continue the session.`;
		const fixed = [...prefix, ...metadata, instruction].join("\n\n");
		const outputBudget = Math.max(0, maxCompletion - fixed.length - 8);
		const outputBlock = truncateChars(output, outputBudget, "Completion output");
		let content = [...prefix, outputBlock, ...metadata, instruction].filter(Boolean).join("\n\n");
		if (content.length > maxCompletion) {
			content = truncateChars(content, maxCompletion, "Completion");
		}
		const message = {
			customType: "subagent-complete",
			content,
			display: true,
			details: s,
		};
		if (s.parentRunId) {
			const parent = this.runs.get(s.parentRunId);
			if (parent?.session && !parent.done) {
				try {
					await parent.session.sendCustomMessage(message, { triggerTurn: true, deliverAs: "followUp" });
					return true;
				} catch {
					// Fall through to the root orchestrator below.
				}
			}
		}
		try {
			await this.pi.sendMessage(message, { triggerTurn: true, deliverAs: "followUp" });
			return true;
		} catch {
			// The parent session may have been replaced or shut down; retry from the queue.
			return false;
		}
	}

	private scheduleWidgetUpdate(): void {
		if (this.widgetTimer) return;
		this.widgetTimer = setTimeout(() => {
			this.widgetTimer = undefined;
			this.updateWidget();
		}, 100);
		this.widgetTimer.unref?.();
	}

	private updateWidget(): void {
		const ctx = this.rootCtx;
		if (!ctx || this.disposed || !ctx.hasUI || ctx.mode !== "tui") return;
		const now = Date.now();
		const runs = this.listRuns().filter(
			(run) => isActive(run) || (run.summary.endedAt !== undefined && now - run.summary.endedAt < 30_000),
		);
		if (runs.length === 0) {
			try {
				ctx.ui.setWidget("subagents", undefined);
			} catch {
				// The session context may have been replaced.
			}
			return;
		}
		let theme;
		try {
			theme = ctx.ui.theme;
		} catch {
			return;
		}
		const active = runs.filter(isActive).length;
		const lines = [
			`${theme.fg("accent", theme.bold("Subagents"))} ${theme.fg("dim", `${active} active · ${runs.length} shown`)}`,
		];
		for (const run of runs.slice(0, 6)) {
			const s = run.summary;
			const icon =
				s.status === "completed"
					? theme.fg("success", "✓")
					: isFailure(run)
						? theme.fg("error", "✗")
						: s.status === "waiting"
							? theme.fg("accent", "?")
							: s.status === "queued"
								? theme.fg("muted", "·")
								: theme.fg("warning", "⏳");
			const name = theme.fg("toolTitle", s.name);
			const id = theme.fg("dim", `[${s.id}]`);
			const meta = theme.fg("muted", `${s.background ? "bg" : "fg"} ${s.access}`);
			const stalled = s.stalled ? theme.fg("warning", " · stalled") : "";
			const retired = s.retired ? theme.fg("warning", " · retired") : "";
			const activity = s.lastActivity ? theme.fg("dim", ` · ${oneLine(s.lastActivity, 60)}`) : "";
			const elapsed = formatDuration((s.endedAt ?? now) - s.createdAt);
			lines.push(`${icon} ${name} ${id} ${meta}${stalled}${retired}${theme.fg("dim", ` · ${elapsed}`)}${activity}`);
		}
		if (runs.length > 6) lines.push(theme.fg("muted", `… +${runs.length - 6} more`));
		try {
			ctx.ui.setWidget("subagents", lines);
		} catch {
			// The session context may have been replaced.
		}
	}

	getConfig(): Config {
		return this.config;
	}

	getResultStore(): ResultStore {
		return this.resultStore;
	}

	markRunRetired(run: Run): void {
		run.retired = true;
		run.summary.retired = true;
		this.scheduleWidgetUpdate();
	}

	async sendMessage(id: string, message: string): Promise<string> {
		const run = this.requireRun(id);
		const result = run.done
			? await this.resumeCompleted(run, message, { notifyOnComplete: true })
			: await this.send(run, message);
		if (result.isError) throw new Error(result.text);
		this.retainRuns();
		return result.text;
	}

	async cancelRun(id: string): Promise<void> {
		const run = this.requireRun(id);
		await this.cancel(run);
	}


}
