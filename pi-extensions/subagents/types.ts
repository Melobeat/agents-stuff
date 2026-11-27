import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { AgentSession, ScopedModel } from "@earendil-works/pi-coding-agent";

export type Access = "read" | "write";
export type TemplateName = "scout" | "worker" | "reviewer" | "oracle";

export type RunStatus =
	| "queued"
	| "running"
	| "waiting"
	| "completed"
	| "failed"
	| "aborted"
	| "cancelled"
	| "timeout"
	| "limit";

export interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

export interface Config {
	maxConcurrent: number;
	maxTasksPerCall: number;
	maxTurns: number;
	maxDurationMs: number;
	forkMaxTokens: number;
	retainedSessions: number;
	maxOutputChars: number;
	maxCompletionChars: number;
	maxCombinedChars: number;
	maxDepth: number;
	stallAfterMs: number;
	questionTimeoutMs: number;
	startupTimeoutMs: number;
	allowedModels: string[];
}

/**
 * A reusable role preset. Built-in templates and markdown agent definitions
 * share this shape; a definition replaces a template with the same name.
 */
export interface AgentPreset {
	name: string;
	label: string;
	description: string;
	access: Access;
	/** Omitted means every parent tool; an explicit empty list means no tools. */
	tools?: readonly string[];
	role: string;
	model?: string;
	thinking?: ThinkingLevel;
	/** Agent or template names this run may spawn. Empty means no nesting. */
	spawnAgents: readonly string[];
	source: "template" | "user" | "project";
}

export interface TaskSpec {
	name?: string;
	/** Named markdown agent definition (or a built-in template name). */
	agent?: string;
	template?: TemplateName;
	role?: string;
	task: string;
	context: string;
	access?: Access;
	tools?: string[];
	fork?: boolean;
	background?: boolean;
	/** Per-task model override (`provider/model` or bare model id). */
	model?: string;
	/** Per-task thinking override. */
	thinking?: ThinkingLevel;
	/** Override the configured model-step budget for this task. */
	maxTurns?: number;
	/** Override the configured wall-clock budget (ms) for this task. */
	maxDurationMs?: number;
}

export interface RunLimits {
	maxTurns: number;
	maxDurationMs: number;
}

export interface SpawnParams {
	tasks: TaskSpec[];
}

export type ControlAction = "wait" | "send" | "cancel" | "list" | "answer" | "agents";

export interface ControlParams {
	action: ControlAction;
	id?: string;
	message?: string;
}

export interface PendingQuestion {
	id: string;
	text: string;
	createdAt: number;
	resolve: (answer: string) => void;
	reject: (error: Error) => void;
	timer?: ReturnType<typeof setTimeout>;
}

export interface RunSummary {
	id: string;
	name: string;
	agent?: string;
	template?: TemplateName;
	role: string;
	task: string;
	context: string;
	access: Access;
	tools: string[];
	fork: boolean;
	background: boolean;
	status: RunStatus;
	createdAt: number;
	startedAt?: number;
	endedAt?: number;
	usage: UsageStats;
	model?: string;
	thinking?: ThinkingLevel;
	output?: string;
	error?: string;
	warnings: string[];
	lastActivity?: string;
	files: string[];
	/** Root tasks are depth 1; a child of a child is depth 2. */
	depth: number;
	parentRunId?: string;
	parentName?: string;
	/** No child event within stallAfterMs. */
	stalled?: boolean;
	/** Pending question text while status is waiting. */
	question?: string;
}

export interface Run {
	summary: RunSummary;
	preamble: string;
	taskPrompt: string;
	cwd: string;
	projectTrusted: boolean;
	parentModel?: Model<any>;
	parentThinkingLevel: ThinkingLevel;
	/** Explicit model/thinking resolved from the task or its definition. */
	model?: Model<any>;
	thinkingLevel?: ThinkingLevel;
	scopedModels: ScopedModel[];
	forkMessages: AgentMessage[];
	/** Wall clock at the start of the current turn; used to show only new activity. */
	turnStartedAt?: number;
	/** Turns in the current prompt invocation, used for the maxTurns budget. */
	turnCount?: number;
	/** Effective limits for this run, after per-task overrides. */
	limits: RunLimits;
	/** Set once the soft limit has asked the child to wrap up. */
	wrapUpRequested?: boolean;
	lastAssistant?: AssistantMessage;
	done: boolean;
	collected?: boolean;
	waiters: Array<() => void>;
	startWaiter?: (started: boolean) => void;
	slotHeld: boolean;
	/** Ancestor run whose concurrency slot this foreground run is borrowing. */
	slotBorrowedFrom?: string;
	pendingSteers: string[];
	/** Nesting depth; root tasks are depth 1. */
	depth: number;
	parentRunId?: string;
	spawnAllowlist: string[];
	/** Last child event, used by the stall watchdog. */
	lastEventAt?: number;
	question?: PendingQuestion;
	/** Last answered question, so stale notifications can be answered idempotently. */
	lastAnsweredQuestion?: { id: string; text: string; answer: string };
	/** Rejects a pending startup wait when the run is stopped. */
	startupReject?: (error: Error) => void;
	abortReason?: string;
	/** Parent-facing explanation for the stop, set with abortReason. */
	abortMessage?: string;
	timer?: ReturnType<typeof setTimeout>;
	softTimer?: ReturnType<typeof setTimeout>;
	writeRelease?: () => void;
	writeCancel?: () => void;
	session?: AgentSession;
	unsubscribe?: () => void;
	resumePromise?: Promise<void>;
	/** Report from before a resume, restored if the resume fails. */
	resumePreviousOutput?: string;
	/** Set when a TUI resume should report completion like a background run. */
	notifyOnComplete?: boolean;
	/** Set when a send-initiated resume must not notify the parent again. */
	suppressCompletion?: boolean;
}

export type DisplayItem =
	| { type: "text"; text: string }
	| { type: "toolCall"; name: string; args: Record<string, unknown> };

export interface SubagentDetails {
	runs: RunSummary[];
	isError: boolean;
}

export interface ControlDetails {
	action: ControlAction | "error";
	runs: RunSummary[];
	isError: boolean;
}

export interface QuestionDetails {
	runId: string;
	name: string;
	question: string;
	depth: number;
	parentName?: string;
	status: RunStatus;
}
