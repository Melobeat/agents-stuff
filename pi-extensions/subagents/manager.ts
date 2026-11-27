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
import { buildForkMessages } from "./fork.ts";
import { modelRef, resolveTaskModel } from "./models.ts";
import { TEMPLATES, buildPreamble, buildRole, buildTaskPrompt } from "./prompts.ts";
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

function estimateContextTokens(ctx: ExtensionContext): number {
	const usage = ctx.getContextUsage();
	if (typeof usage?.tokens === "number" && usage.tokens > 0) return usage.tokens;
	try {
		let chars = 0;
		for (const message of ctx.sessionManager.buildSessionProjection().messages) {
			chars += JSON.stringify(message).length;
		}
		return Math.ceil(chars / 4);
	} catch {
		return 0;
	}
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

	constructor(
		pi: ExtensionAPI,
		config: Config = loadConfig(),
		createSession?: (run: Run) => Promise<AgentSession>,
	) {
		this.pi = pi;
		this.config = config;
		this.createSession = createSession ?? ((run) => createChildSession(run, this));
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

		const update = onUpdate
			? () => {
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
		if (foregroundPromises.length > 0) {
			await Promise.all(foregroundPromises);
		}

		const isError = runs.some(isFailure);
		return {
			content: [{ type: "text", text: this.renderSpawnContent(runs, false) }],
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
				: this.listRuns(callerRun).filter(isActive);
			if (targets.length === 0) {
				return {
					content: [{ type: "text", text: "No active subagents to wait for." }],
					details: { action: "wait", runs: [], isError: false },
					isError: false,
				};
			}
			const waited = await Promise.all(targets.map((run) => this.waitForRun(run, signal)));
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

		let forkMessages: AgentMessage[] = [];
		if (spec.fork) {
			const tokens = estimateContextTokens(ctx);
			checkForkCap(tokens, this.config.forkMaxTokens);
			forkMessages = buildForkMessages(ctx.sessionManager.buildSessionProjection().messages);
		}

		const role = buildRole(spec, preset);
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
			forkMessages,
			limits: resolveLimits(spec, this.config),
			done: false,
			waiters: [],
			slotHeld: false,
			pendingSteers: [],
			depth,
			parentRunId: parentRun?.summary.id,
			spawnAllowlist,
		};
		run.preamble = buildPreamble(summary, summary.role, spawnAllowlist);
		run.taskPrompt = buildTaskPrompt(summary.task, summary.context);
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
		run.collected = false;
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
				run.summary.warnings.push("Child stopped at its output limit; the result may be incomplete.");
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
				run.summary.lastActivity = oneLine(messageText(message) || "thinking", 100);
			}
			this.emitUpdate(run, onUpdate);
			this.scheduleWidgetUpdate();
			return;
		}
		if (event.type === "turn_end") {
			run.turnCount = (run.turnCount ?? 0) + 1;
			run.summary.usage.turns = Math.max(run.summary.usage.turns, run.turnCount);
			const { maxTurns } = run.limits;
			const softAt = Math.max(1, Math.floor(maxTurns * 0.8));
			if (softAt < maxTurns && run.turnCount >= softAt) {
				this.requestWrapUp(run, `${maxTurns - run.turnCount} model step${maxTurns - run.turnCount === 1 ? "" : "s"} left`);
			}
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
		if (run.done || run.abortReason || run.wrapUpRequested || run.question) return;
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

	private completeRun(run: Run, status: RunStatus, error?: string): void {
		if (run.done) return;
		run.done = true;
		run.summary.status = status;
		run.summary.endedAt = Date.now();
		run.summary.stalled = false;
		run.summary.output = run.summary.output || runOutput(run);
		if (error) run.summary.error = error;
		// A failed resume keeps the report from before the resume started. Do this
		// before queueCompletion so a TUI notification carries the old report too.
		if (isFailure(run) && run.resumePreviousOutput !== undefined) {
			run.summary.output = run.resumePreviousOutput;
		}
		run.resumePreviousOutput = undefined;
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
			!run.collected &&
			!this.disposed;
		run.suppressCompletion = false;
		run.notifyOnComplete = false;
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
		const completed = [...this.runs.values()]
			.filter((run) => run.done && !isActive(run))
			.sort((a, b) => (a.summary.endedAt ?? a.summary.createdAt) - (b.summary.endedAt ?? b.summary.createdAt));
		while (completed.length > this.config.retainedSessions) {
			const run = completed.shift();
			if (!run) break;
			// An uncollected completion is already copied into pendingCompletions,
			// so the summary survives even when the live session is released.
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
		options: { notifyOnComplete?: boolean } = {},
	): Promise<SendOutcome> {
		if (run.question) {
			this.answerQuestion(run, message);
			return {
				text: `Answered ${run.summary.name} [${run.summary.id}]: ${message}`,
				isError: false,
			};
		}
		if (!run.session) {
			if (run.summary.status === "queued" || run.summary.status === "running") {
				run.pendingSteers.push(message);
				this.scheduleWidgetUpdate();
				return {
					text: `Message queued for ${run.summary.name} [${run.summary.id}] when the session starts.`,
					isError: false,
				};
			}
			throw new Error(`Subagent ${run.summary.id} has no live session. Start a new task instead.`);
		}
		if (run.resumePromise) {
			return {
				text: `Subagent ${run.summary.name} [${run.summary.id}] is already resuming; wait for it to finish.`,
				isError: true,
			};
		}
		if (!run.done) {
			// sendUserMessage defaults to no template expansion; be explicit because steering
			// messages are arbitrary text and must not run extension commands or templates.
			await run.session.sendUserMessage(message, {
				deliverAs: "steer",
				expandPromptTemplates: false,
			});
			this.scheduleWidgetUpdate();
			return {
				text: `Message queued for ${run.summary.name} [${run.summary.id}] at its next turn boundary.`,
				isError: false,
			};
		}

		const previousOutput = run.summary.output ?? runOutput(run);
		this.pendingCompletions.delete(run.summary.id);
		run.notifyOnComplete = options.notifyOnComplete ?? false;
		run.suppressCompletion = options.notifyOnComplete !== true;
		run.resumePreviousOutput = previousOutput;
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

		const blocks = [header];
		if (s.error) blocks.push(`Error: ${truncateChars(s.error, 500, "Error")}`);
		if (s.question) {
			blocks.push(`Question: ${truncateChars(s.question, 500, "Question")}`);
			blocks.push(`Answer with subagent_control({ action: "answer", id: "${s.id}", message: "..." }).`);
		}
		if (partial && isActive(run) && s.lastActivity) {
			blocks.push(`Last activity: ${truncateChars(s.lastActivity, 200, "Activity")}`);
		}
		if (s.warnings.length > 0) {
			blocks.push(`Warnings: ${truncateChars(s.warnings.join(" | "), 500, "Warnings")}`);
		}
		if (s.background && isActive(run)) {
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
		const prefix =
			activeBackground.length > 0
				? [
						`${activeBackground.length} background subagent${activeBackground.length === 1 ? "" : "s"} running. They will send a completion message; use subagent_control wait/send/cancel/list for control.`,
					]
				: [];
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
		if (s.lastActivity && isActive(run)) {
			line += ` · ${truncateChars(s.lastActivity, 200, "Activity")}`;
		}
		if (s.usage.turns) line += ` · ${formatUsageStats(s.usage)}`;

		const blocks = [line];
		if (s.question) blocks.push(`  Question: ${truncateChars(s.question, 500, "Question")}`);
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
		const content = [
			`Subagent ${s.name} [${s.id}] ${s.status}.`,
			s.background ? "This was a background run." : "",
			truncateChars(output, this.config.maxCompletionChars, "Completion output"),
			`Use subagent_control({ action: "wait", id: "${s.id}" }) to retrieve it, or "send" to continue the session.`,
		]
			.filter(Boolean)
			.join("\n\n");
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
			const activity = s.lastActivity ? theme.fg("dim", ` · ${oneLine(s.lastActivity, 60)}`) : "";
			const elapsed = formatDuration((s.endedAt ?? now) - s.createdAt);
			lines.push(`${icon} ${name} ${id} ${meta}${stalled}${theme.fg("dim", ` · ${elapsed}`)}${activity}`);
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

	async sendMessage(id: string, message: string): Promise<string> {
		const run = this.requireRun(id);
		const result = await this.send(run, message, { notifyOnComplete: true });
		if (result.isError) throw new Error(result.text);
		return result.text;
	}

	async cancelRun(id: string): Promise<void> {
		const run = this.requireRun(id);
		await this.cancel(run);
	}


}
