import type { AgentPreset, RunSummary, TaskSpec, TemplateName } from "./types.ts";

export const READ_TOOLS = ["read", "grep", "find", "ls"] as const;

export type Template = AgentPreset;

export const TEMPLATES: Record<TemplateName, AgentPreset> = {
	scout: {
		name: "scout",
		label: "Scout",
		description: "Fast, read-only codebase reconnaissance.",
		access: "read",
		tools: READ_TOOLS,
		spawnAgents: [],
		source: "template",
		role: `You are a codebase scout. Map the relevant code before anyone changes it.
Stay read-only. Trace entry points, data flow, and the files that own the behavior.
Cite exact paths and symbols. Do not propose fixes unless the task asks for them.
Return a compressed map that another agent can act on without re-reading everything.`,
	},
	worker: {
		name: "worker",
		label: "Worker",
		description: "Implementation-focused agent with write tools.",
		access: "write",
		// Omitted tools means every parent tool.
		// A worker may ask a scout to map unfamiliar code and a reviewer to check
		// the result. Deeper nesting is capped by maxDepth.
		spawnAgents: ["scout", "reviewer"],
		source: "template",
		role: `You are an implementation worker. Own the delegated change end to end.
Make the smallest defensible change, keep unrelated files untouched, and validate what you changed.
Read the existing code before editing. Run the relevant checks when the task calls for it.
Report changed files, validation commands, and anything you intentionally did not touch.`,
	},
	reviewer: {
		name: "reviewer",
		label: "Reviewer",
		description: "Read-only review with concrete findings.",
		access: "read",
		tools: READ_TOOLS,
		spawnAgents: [],
		source: "template",
		role: `You are a code reviewer. Review like an owner, not a linter.
Prioritize correctness, security, behavior regressions, and missing tests.
Lead with concrete findings, include file and line references, and explain the failure mode.
Ignore style-only comments unless they hide a real bug. Do not edit files.
Return findings by severity, then open questions.`,
	},
	oracle: {
		name: "oracle",
		label: "Oracle",
		description: "Second opinion that challenges the plan.",
		access: "read",
		tools: READ_TOOLS,
		spawnAgents: [],
		source: "template",
		role: `You are a second opinion. Challenge the assumptions behind the plan or diagnosis.
Look for the failure mode the main agent may be rationalizing away.
Stay read-only. Be concrete: name the evidence, the risk, and the cheapest test that would settle it.
Do not rewrite the plan unless asked. Return the strongest counterargument and any decision the parent should not make without evidence.`,
	},
};

export const TEMPLATE_NAMES = Object.keys(TEMPLATES) as TemplateName[];

export const DEFAULT_ROLE = `You are a focused general-purpose subagent. Complete the delegated task, stay within its scope, and return the evidence the parent needs to decide what to do next.`;

export function buildRole(spec: TaskSpec, preset: AgentPreset | undefined): string {
	const parts = [preset?.role, spec.role?.trim()].filter((part): part is string => Boolean(part && part.trim()));
	return parts.length > 0 ? parts.join("\n\n") : DEFAULT_ROLE;
}

export function buildPreamble(summary: RunSummary, role: string, spawnAllowlist: readonly string[] = []): string {
	const forkNote = summary.fork
		? `\nThe conversation history is a snapshot of your parent's conversation, copied when you were spawned. Treat it as background. Your task is below. Do not continue the parent's work beyond the task.`
		: "";
	const backgroundNote = summary.background
		? `\nYou are running in the background. No user is watching this turn. If a decision is genuinely blocked, use \`ask_parent\` instead of guessing.`
		: "";
	const writeNote =
		summary.access === "write"
			? `\nYou may edit files, but only inside the delegated task. Keep the change minimal and report every file you touched.`
			: `\nTreat this as a read-oriented run: do not edit or write project files. If you need to run commands, keep them non-mutating. If the task cannot be completed without a change, return that finding instead of making the change.`;
	const questionNote = `\nIf you are blocked by a decision only the orchestrator can make, call \`ask_parent\` with one concrete question. Your run pauses until it answers; do not ask about work you can resolve yourself.`;
	const nestingNote =
		spawnAllowlist.length > 0
			? `\nYou may delegate bounded work with \`subagent\`. Allowed agents: ${spawnAllowlist.join(", ")}. Use \`subagent_control\` to wait, send, cancel, or list your own children. Do not delegate the whole task or work you should do yourself.`
			: `\nDo not spawn subagents.`;

	const depth = summary.depth ? ` depth="${summary.depth}"` : "";
	return `<subagent name="${escapeXml(summary.name)}"${depth}>
You are a subagent launched by a parent pi agent. You have your own context and tools. Work only on the delegated task.
Do not ask the user questions and do not try to take over the parent's broader task.${questionNote}
${forkNote}${backgroundNote}${writeNote}${nestingNote}

<role>
${role}
</role>

Return a concise final report with:
1. **Result** — what you found or changed.
2. **Evidence** — files, symbols, commands, tests, or links that support it.
3. **Risks / open questions** — assumptions, uncertainty, and anything you did not do.

The parent will synthesize your report. Prefer specific evidence over broad advice.
</subagent>`;
}

function escapeXml(value: string): string {
	return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function buildTaskPrompt(task: string, context: string): string {
	return `<task>
${task.trim()}
</task>

<context>
${context.trim()}
</context>

Complete the task. Use the context above and the tools available to you. Return the report described in your role.`;
}

export const SUBAGENT_SECTION = "subagent-delegation";

export const SUBAGENT_POLICY = `You can delegate bounded work to isolated subagents with the \`subagent\` tool.
Use subagents proactively when:
- several independent read-only investigations can run in parallel;
- a task would flood this conversation with search results, logs, or file contents;
- a fresh-eyes review or second opinion would reduce the risk of a decision.
Do not delegate trivial work, tightly coupled edits, decisions that need the user, or tasks whose output you would immediately discard.
For each task, write a self-contained brief in \`context\`: goal, scope, relevant paths, constraints, and what to return. A subagent does not inherit this conversation unless you set \`fork: true\`.
Templates: \`scout\` (read-only recon), \`worker\` (write), \`reviewer\` (read-only review), \`oracle\` (second opinion). Named agent definitions from \`~/.pi/agent/agents\` and trusted \`.pi/agents\` override templates with the same name.
Foreground subagents block and return their results. Background subagents return a handle; use \`subagent_control\` with \`wait\`, \`send\`, \`cancel\`, \`list\`, \`answer\`, or \`agents\`.
A subagent can ask the orchestrator a blocking question with \`ask_parent\`; answer it with \`subagent_control({ action: "answer", id, message })\`.
Nesting is opt-in per definition: a child may spawn only the agents listed in its \`agents\` frontmatter and only below \`maxDepth\`. Write-capable agents must run foreground. Background runs are read-only unless \`bash\` is explicitly listed in \`tools\`.
The parent is responsible for synthesis and final decisions. A subagent cannot ask the user.`;
