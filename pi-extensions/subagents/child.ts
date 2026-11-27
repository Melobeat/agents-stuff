import {
	createAgentSession,
	createCodemodeExtension,
	createMcpExtension,
	createToolSearchExtension,
	DefaultResourceLoader,
	getAgentDir,
	SessionManager,
	SettingsManager,
	type AgentSession,
	type Extension,
	type LoadExtensionsResult,
} from "@earendil-works/pi-coding-agent";
import { appendForkMessages } from "./fork.ts";
import type { SubagentManager } from "./manager.ts";
import { childToolNames, createChildToolExtension } from "./tools.ts";
import type { Run } from "./types.ts";

function isSelfExtension(extension: Extension): boolean {
	// Inline factories are tools we inject into this child on purpose. Only
	// filter file-based copies of this extension, which would recurse.
	if (extension.path.startsWith("<inline:")) return false;
	return (
		extension.tools.has("subagent") ||
		extension.tools.has("subagent_control") ||
		extension.tools.has("ask_parent") ||
		extension.commands.has("subagents") ||
		/[\\/]subagents[\\/]/.test(extension.resolvedPath)
	);
}

function withoutSelf(base: LoadExtensionsResult): LoadExtensionsResult {
	return {
		...base,
		extensions: base.extensions.filter((extension) => !isSelfExtension(extension)),
	};
}

export function createChildSettings(run: Run): SettingsManager {
	return SettingsManager.create(run.cwd, getAgentDir(), {
		projectTrusted: run.projectTrusted,
	});
}

/**
 * Whether a child can reach MCP tools at all. Without codemode, tool_search, or
 * an explicitly listed `mcp__*` tool, a child cannot call them, so loading MCP
 * would only start server processes for the lifetime of the retained session.
 */
export function needsMcp(tools: readonly string[]): boolean {
	return tools.some(
		(tool) => tool === "codemode" || tool === "tool_search" || tool.startsWith("mcp__"),
	);
}

export function findMissingChildTools(
	tools: readonly string[],
	active: ReadonlySet<string>,
): string[] {
	// MCP servers connect asynchronously; their tools may still arrive before the
	// first prompt waits for them.
	return tools.filter((tool) => !tool.startsWith("mcp__") && !active.has(tool));
}

export async function createChildSession(run: Run, manager?: SubagentManager): Promise<AgentSession> {
	const settingsManager = createChildSettings(run);
	// The CLI loads these as built-in extensions. SDK sessions must add them
	// explicitly, otherwise inherited tool names such as `codemode` do not exist.
	// MCP is conditional: each enabled server is a process that outlives the run
	// while the session is retained, and a read-only child cannot reach its tools.
	const extensionFactories = [createCodemodeExtension(), createToolSearchExtension()];
	if (needsMcp(run.summary.tools)) extensionFactories.push(createMcpExtension());
	const injectedTools = manager ? childToolNames(run, manager.getConfig().maxDepth) : [];
	if (manager) extensionFactories.push(createChildToolExtension(manager, run));
	const toolNames = [...run.summary.tools, ...injectedTools];

	const loader = new DefaultResourceLoader({
		cwd: run.cwd,
		agentDir: getAgentDir(),
		settingsManager,
		extensionFactories,
		extensionsOverride: withoutSelf,
		appendSystemPromptOverride: (base) => [...base, run.preamble],
	});
	await loader.reload({
		resolveProjectTrust: async () => run.projectTrusted,
	});

	const sessionManager = SessionManager.inMemory(run.cwd);
	if (run.summary.fork) {
		appendForkMessages(sessionManager, run.forkMessages);
	}

	const { session } = await createAgentSession({
		cwd: run.cwd,
		agentDir: getAgentDir(),
		model: run.model ?? run.parentModel,
		thinkingLevel: run.thinkingLevel ?? run.parentThinkingLevel,
		scopedModels: run.scopedModels ?? [],
		tools: toolNames,
		resourceLoader: loader,
		settingsManager,
		sessionManager,
	});

	try {
		await session.bindExtensions({ mode: "print" });
	} catch (error) {
		run.summary.warnings.push(
			`Extension startup warning: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	const active = new Set(session.getActiveToolNames());
	const missing = findMissingChildTools(toolNames, active);
	if (missing.length > 0) {
		run.summary.warnings.push(`Tools unavailable in child session: ${missing.join(", ")}`);
	}
	if (session.model) run.summary.model = `${session.model.provider}/${session.model.id}`;
	return session;
}
