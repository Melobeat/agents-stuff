import { availableAgentNames, resolveAgentPreset, THINKING_LEVELS } from "./definitions.ts";
import type { DefinitionSet } from "./definitions.ts";
import { READ_TOOLS } from "./prompts.ts";
import type { Access, AgentPreset, Config, Run, RunLimits, TaskSpec } from "./types.ts";

export class SpecError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SpecError";
	}
}

export function checkForkCap(tokens: number, maxTokens: number): void {
	if (tokens > maxTokens) {
		throw new SpecError(
			`Fork context is about ${tokens} tokens, above the limit of ${maxTokens}. Use a fresh context with a written brief, or raise forkMaxTokens in subagents.json.`,
		);
	}
}

/** Bounds for per-task overrides. Config values are bounded separately in config.ts. */
export const TASK_LIMIT_BOUNDS = {
	maxTurns: { min: 1, max: 500 },
	maxDurationMs: { min: 1_000, max: 7_200_000 },
} as const;

function checkLimit(name: keyof typeof TASK_LIMIT_BOUNDS, value: number | undefined, fallback: number): number {
	if (value === undefined) return fallback;
	const { min, max } = TASK_LIMIT_BOUNDS[name];
	if (!Number.isInteger(value) || value < min || value > max) {
		throw new SpecError(`${name} must be an integer between ${min} and ${max}.`);
	}
	return value;
}

/**
 * Resolve the model-step and wall-clock budget for one run.
 * A task may tighten or raise the configured budget within fixed bounds.
 */
export function resolveLimits(
	spec: Pick<TaskSpec, "maxTurns" | "maxDurationMs">,
	config: Config,
): RunLimits {
	return {
		maxTurns: checkLimit("maxTurns", spec.maxTurns, config.maxTurns),
		maxDurationMs: checkLimit("maxDurationMs", spec.maxDurationMs, config.maxDurationMs),
	};
}

export function isWriter(run: Pick<Run, "summary">): boolean {
	return (
		run.summary.access === "write" ||
		run.summary.tools.some(
			(tool) => tool === "edit" || tool === "write" || tool === "bash" || tool === "powershell",
		)
	);
}

export function resolveTools(
	spec: TaskSpec,
	preset: AgentPreset | undefined,
	parentTools: string[],
): { access: Access; tools: string[] } {
	const access: Access = spec.access ?? preset?.access ?? "read";
	const orchestration = new Set(["subagent", "subagent_control", "ask_parent"]);
	const parentSet = new Set(parentTools.filter((tool) => !orchestration.has(tool)));

	let tools: string[];
	if (spec.tools !== undefined) {
		tools = [
			...new Set(
				spec.tools
					.filter((tool) => typeof tool === "string" && tool.trim())
					.map((tool) => tool.trim()),
			),
		];
	} else if (preset?.tools !== undefined) {
		// A definition's explicit list is authoritative. An empty list means no
		// tools; an omitted list means all tools. `access` still controls whether
		// writes are allowed and whether the run is serialized.
		tools = preset.tools.filter((tool) => parentSet.has(tool));
	} else if (access === "read") {
		tools = READ_TOOLS.filter((tool) => parentSet.has(tool));
	} else {
		tools = [...parentSet];
	}

	if (spec.background && access === "write") {
		throw new SpecError("Write-capable subagents must run foreground. Set background: false or access: read.");
	}
	if (spec.background && tools.some((tool) => tool === "edit" || tool === "write")) {
		throw new SpecError(
			"Background subagents cannot use edit or write. Run the task foreground or use a read-only tool set.",
		);
	}
	if (access === "read" && tools.some((tool) => tool === "edit" || tool === "write")) {
		throw new SpecError("access: read cannot include edit or write. Use access: write for a foreground writer.");
	}
	if (spec.tools?.some((tool) => orchestration.has(tool))) {
		throw new SpecError(
			"Subagents cannot request orchestration tools explicitly; nesting is granted by an agent definition's agents list.",
		);
	}
	const missing = tools.filter((tool) => !parentSet.has(tool));
	if (missing.length > 0) {
		throw new SpecError(
			`These tools are not active in the parent session: ${missing.join(", ")}. Active: ${[...parentSet].sort().join(", ")}. Omit tools to inherit them.`,
		);
	}

	return { access, tools };
}

export function validateSpec(spec: TaskSpec, definitions?: DefinitionSet): AgentPreset | undefined {
	if (!spec.task?.trim()) throw new SpecError("Each task needs a non-empty task.");
	if (!spec.context?.trim()) {
		throw new SpecError(
			"Each task needs a context brief. Include the goal, scope, relevant paths, constraints, and what to return.",
		);
	}
	// Models send blank strings for "not set"; treat them as omitted.
	if (spec.agent !== undefined && !spec.agent.trim()) spec.agent = undefined;
	if (spec.model !== undefined && !spec.model.trim()) spec.model = undefined;
	if (spec.agent && spec.template) {
		// Models send both fields; prefer `agent` as documented instead of failing the run.
		spec.template = undefined;
	}

	let preset: AgentPreset | undefined;
	if (spec.agent || spec.template) {
		preset = resolveAgentPreset(spec, definitions);
		if (!preset) {
			const names = availableAgentNames(definitions);
			throw new SpecError(
				`Unknown agent "${spec.agent ?? spec.template}". Available: ${names.join(", ")}.`,
			);
		}
	} else if (!spec.role?.trim()) {
		throw new SpecError(
			"Each task needs an agent, a template (scout, worker, reviewer, oracle), or an inline role.",
		);
	}

	if (spec.thinking !== undefined && !(THINKING_LEVELS as readonly string[]).includes(spec.thinking)) {
		throw new SpecError(`thinking must be one of ${THINKING_LEVELS.join(", ")}.`);
	}

	return preset;
}
