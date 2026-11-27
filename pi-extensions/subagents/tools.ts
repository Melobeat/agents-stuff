import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool, type AgentToolResult, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { THINKING_LEVELS } from "./definitions.ts";
import type { SubagentManager } from "./manager.ts";
import { TEMPLATES } from "./prompts.ts";
import type {
	ControlAction,
	ControlDetails,
	ControlParams,
	Run,
	SubagentDetails,
	SpawnParams as SpawnParamsSpec,
} from "./types.ts";
import {
	renderCompletion,
	renderControlCall,
	renderControlResult,
	renderSubagentCall,
	renderSubagentResult,
} from "./ui.ts";

export const CONTROL_ACTIONS = ["wait", "send", "cancel", "list", "answer", "agents"] as const;

const ThinkingEnum = StringEnum(THINKING_LEVELS as unknown as readonly string[], {
	description: "Thinking level override. Defaults to the agent definition, then the parent's level.",
});

export const TaskSchema = Type.Object({
	name: Type.Optional(
		Type.String({
			description: "Short label for this run, shown in the UI and used by subagent_control. Defaults to the agent or template name.",
		}),
	),
	agent: Type.Optional(
		Type.String({
			description:
				"Named agent definition from ~/.pi/agent/agents or a trusted .pi/agents, or a built-in template name. Reusable definitions can pin model, thinking, tools, and nesting.",
		}),
	),
	template: Type.Optional(
		StringEnum(Object.keys(TEMPLATES) as [string, ...string[]], {
			description: "Built-in starter role (alias for agent). Ignored when agent is set.",
		}),
	),
	role: Type.Optional(
		Type.String({
			description:
				"Extra inline role instructions, appended to the agent or template role. Required if neither is given.",
		}),
	),
	task: Type.String({ description: "The bounded task to complete. Be specific about the deliverable." }),
	context: Type.String({
		description:
			"Required self-contained brief: goal, scope, relevant paths/symbols, constraints, and what to return. The child does not inherit this conversation unless fork is true.",
		minLength: 1,
	}),
	access: Type.Optional(
		StringEnum(["read", "write"] as const, {
			description:
				"Tool ceiling. read = the parent's read-only tools plus explicitly listed extras; write = parent tools minus orchestration. Defaults to the agent definition. Write agents must run foreground.",
		}),
	),
	tools: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"Optional exact tool allowlist from your active tools. Replaces the preset. Background runs may list bash explicitly but cannot use edit/write.",
		}),
	),
	model: Type.Optional(
		Type.String({
			description:
				"Optional model override (`provider/model` or a bare id). Must be available to this session and allowed by allowedModels. Omit to inherit the parent model.",
		}),
	),
	thinking: Type.Optional(ThinkingEnum),
	fork: Type.Optional(
		Type.Boolean({
			description:
				"Copy this conversation into the child as context. Subject to forkMaxTokens. Default false; a written context brief is cheaper.",
		}),
	),
	background: Type.Optional(
		Type.Boolean({
			description:
				"Return a handle immediately and keep the child running in this pi session. Default false. Background runs cannot use write tools.",
		}),
	),
	maxTurns: Type.Optional(
		Type.Number({
			description:
				"Override the configured model-step budget for this task (1-500). A soft reminder asks the child to report before the hard stop.",
			minimum: 1,
			maximum: 500,
		}),
	),
	maxDurationMs: Type.Optional(
		Type.Number({
			description: "Override the configured wall-clock budget for this task in milliseconds (1000-7200000).",
			minimum: 1_000,
			maximum: 7_200_000,
		}),
	),
});

export const SpawnParams = Type.Object({
	tasks: Type.Array(TaskSchema, {
		minItems: 1,
		description: "One or more tasks. They run in parallel, bounded by the configured concurrency limit.",
	}),
});

function controlParams(actions: readonly ControlAction[]) {
	return Type.Object({
		action: StringEnum(actions as unknown as readonly string[], {
			description:
				"wait: block for one id or all active runs; send: steer/resume or answer a pending question; cancel: abort; list: show runs; answer: reply to a child question; agents: list definitions.",
		}),
		id: Type.Optional(Type.String({ description: "Run id returned by subagent. Required for send, cancel, and answer." })),
		message: Type.Optional(
			Type.String({ description: "Message for send, or the answer for answer. Queued at the child's next turn boundary." }),
		),
	});
}

function errorResult(message: string): AgentToolResult<SubagentDetails> {
	return {
		content: [{ type: "text", text: message }],
		details: { runs: [], isError: true },
		isError: true,
	};
}

function errorControl(message: string): AgentToolResult<ControlDetails> {
	return {
		content: [{ type: "text", text: message }],
		details: { action: "error", runs: [], isError: true },
		isError: true,
	};
}

function templateLines(): string {
	return Object.keys(TEMPLATES)
		.map((name) => `${name}: ${TEMPLATES[name as keyof typeof TEMPLATES]!.description}`)
		.join("; ");
}

export function createSubagentTool(
	manager: SubagentManager,
	parentRun?: Run,
	getActiveTools: () => string[] = () => [],
) {
	const allowlist = parentRun?.spawnAllowlist ?? [];
	const agentHint =
		parentRun && allowlist.length > 0
			? `Only these agents are allowed at this depth: ${allowlist.join(", ")}.`
			: parentRun
				? "Nesting is not enabled for this agent."
				: "Use agent to select a saved definition; templates remain available.";
	const tool = defineTool<typeof SpawnParams, SubagentDetails>({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate one or more bounded tasks to isolated child agents with their own context and tools.",
			"Each task carries an inline spec: agent or template, task, required context brief, access, tools, model, thinking, fork, and background.",
			agentHint,
			`Templates: ${templateLines()}`,
		].join(" "),
		parameters: SpawnParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			try {
				return await manager.spawn(ctx, params as SpawnParamsSpec, signal, onUpdate, parentRun, getActiveTools());
			} catch (error) {
				return errorResult(error instanceof Error ? error.message : String(error));
			}
		},

		renderCall(args, theme) {
			return renderSubagentCall(args, theme);
		},

		renderResult(result, options, theme) {
			return renderSubagentResult(result, options, theme, manager);
		},
	});
	return tool;
}

export function createControlTool(manager: SubagentManager, parentRun?: Run) {
	const actions = parentRun
		? CONTROL_ACTIONS.filter((action) => action !== "answer" && action !== "agents")
		: CONTROL_ACTIONS;
	const tool = defineTool<ReturnType<typeof controlParams>, ControlDetails>({
		name: "subagent_control",
		label: "Subagent Control",
		description: [
			"Manage subagents created by the `subagent` tool.",
			"`list` shows runs and their status. `wait` blocks for one run id, or all active runs, and returns their reports.",
			"`send` queues a message at a running child's next turn boundary, resumes a completed session, or answers a pending question.",
			"`cancel` aborts a queued, waiting, or running child. Background children also send a completion message automatically.",
			parentRun
				? "A subagent can control only its own direct children."
				: "`answer` replies to a child's `ask_parent` question. `agents` lists available definitions.",
		].join(" "),
		parameters: controlParams(actions),
		executionMode: "sequential",

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			try {
				return await manager.control(ctx, params as ControlParams, signal, parentRun);
			} catch (error) {
				return errorControl(error instanceof Error ? error.message : String(error));
			}
		},

		renderCall(args, theme) {
			return renderControlCall(args, theme);
		},

		renderResult(result, options, theme) {
			return renderControlResult(result, options, theme);
		},
	});
	return tool;
}

const AskParams = Type.Object({
	question: Type.String({
		description: "One concrete question with the decision or missing fact needed to continue.",
		minLength: 1,
	}),
});

export function createAskParentTool(manager: SubagentManager, run: Run) {
	const tool = defineTool<typeof AskParams, { question: string }>({
		name: "ask_parent",
		label: "Ask Parent",
		description:
			"Ask the orchestrator one focused question when the task is genuinely blocked. The run pauses until the orchestrator answers. Do not use it for work you can resolve yourself.",
		parameters: AskParams,
		executionMode: "sequential",

		async execute(_toolCallId, params, signal) {
			try {
				const answer = await manager.askParent(run, params.question, signal);
				return {
					content: [{ type: "text", text: answer }],
					details: { question: params.question },
				};
			} catch (error) {
				return {
					content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
					details: { question: params.question },
					isError: true,
				};
			}
		},

		renderCall(args, _theme) {
			return new Text(`ask_parent: ${args.question}`, 0, 0);
		},

		renderResult(result, _options, _theme) {
			const text = result.content[0];
			return new Text(text?.type === "text" ? text.text : "(no answer)", 0, 0);
		},
	});
	return tool;
}

/** Tools injected into a child session. They are allowlisted in createChildSession. */
export function childToolNames(run: Run, maxDepth: number): string[] {
	const names = ["ask_parent"];
	const allowlist = run.spawnAllowlist ?? [];
	if (run.depth < (maxDepth ?? 2) && allowlist.length > 0) names.push("subagent", "subagent_control");
	return names;
}

/** Extension factory passed to a child session's resource loader. */
export function createChildToolExtension(manager: SubagentManager, run: Run) {
	return (pi: ExtensionAPI): void => {
		pi.registerTool(createAskParentTool(manager, run));
		if (run.depth < (manager.getConfig().maxDepth ?? 2) && (run.spawnAllowlist?.length ?? 0) > 0) {
			pi.registerTool(createSubagentTool(manager, run, () => pi.getActiveTools()));
			pi.registerTool(createControlTool(manager, run));
		}
		pi.registerMessageRenderer("subagent-complete", (message, options, theme) =>
			renderCompletion(message, options, theme),
		);
	};
}
