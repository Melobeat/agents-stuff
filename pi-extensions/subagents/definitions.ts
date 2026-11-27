import * as fs from "node:fs";
import * as path from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { CONFIG_DIR_NAME, getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { TEMPLATES } from "./prompts.ts";
import type { Access, AgentPreset } from "./types.ts";

export const THINKING_LEVELS: readonly ThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

const KNOWN_KEYS = new Set([
	"name",
	"description",
	"model",
	"thinking",
	"tools",
	"access",
	"agents",
	"subagent_agents",
]);

export interface AgentDefinition extends AgentPreset {
	source: "user" | "project";
	filePath: string;
}

export interface DefinitionSet {
	agents: Map<string, AgentDefinition>;
	warnings: string[];
	projectDir?: string;
}

export interface DefinitionOptions {
	userDir?: string;
	projectDir?: string;
	/** Override the nearest-ancestor search (used by tests). */
	projectTrusted?: boolean;
}

function toList(value: unknown): string[] | undefined {
	const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
	const values = raw
		.filter((entry): entry is string => typeof entry === "string")
		.map((entry) => entry.trim())
		.filter(Boolean);
	return values.length > 0 ? [...new Set(values)] : undefined;
}

function stringValue(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function isThinkingLevel(value: string): value is ThinkingLevel {
	return (THINKING_LEVELS as readonly string[]).includes(value);
}

function inferAccess(tools: string[] | undefined): Access {
	if (tools === undefined) return "write";
	return tools.some((tool) => tool === "edit" || tool === "write" || tool === "bash" || tool === "powershell")
		? "write"
		: "read";
}

function labelFor(name: string): string {
	return name
		.split(/[-_]+/)
		.filter(Boolean)
		.map((part) => part[0]!.toUpperCase() + part.slice(1))
		.join(" ");
}

function isDirectory(value: string): boolean {
	try {
		return fs.statSync(value).isDirectory();
	} catch {
		return false;
	}
}

/** Find the nearest ancestor containing .pi/agents, like pi's example loader. */
export function findProjectAgentsDir(cwd: string): string | undefined {
	let current = cwd;
	while (true) {
		const candidate = path.join(current, CONFIG_DIR_NAME, "agents");
		if (isDirectory(candidate)) return candidate;
		const parent = path.dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

function loadDir(
	dir: string,
	source: "user" | "project",
	warnings: string[],
): Map<string, AgentDefinition> {
	const loaded = new Map<string, AgentDefinition>();
	if (!fs.existsSync(dir)) return loaded;

	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
	} catch (error) {
		warnings.push(`${dir}: could not read agent definitions (${error instanceof Error ? error.message : String(error)}).`);
		return loaded;
	}

	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;
		const filePath = path.join(dir, entry.name);

		let parsed: { frontmatter: Record<string, unknown>; body: string };
		try {
			parsed = parseFrontmatter<Record<string, unknown>>(fs.readFileSync(filePath, "utf8"));
		} catch (error) {
			warnings.push(`${filePath}: could not parse frontmatter (${error instanceof Error ? error.message : String(error)}).`);
			continue;
		}

		const fm = parsed.frontmatter;
		if (!fm || typeof fm !== "object" || Array.isArray(fm)) {
			warnings.push(`${filePath}: frontmatter must be a mapping; skipped.`);
			continue;
		}
		const name = stringValue(fm.name);
		if (!name) {
			warnings.push(`${filePath}: missing name; skipped.`);
			continue;
		}
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
			warnings.push(`${filePath}: name "${name}" must be a slug (letters, digits, dot, underscore, dash); skipped.`);
			continue;
		}

		for (const key of Object.keys(fm)) {
			if (!KNOWN_KEYS.has(key)) warnings.push(`${filePath}: unknown key "${key}" ignored.`);
		}

		const toolsValue = fm.tools;
		const tools = toList(toolsValue);
		if (Array.isArray(toolsValue) && toolsValue.some((value) => typeof value !== "string" || !value.trim())) {
			warnings.push(`${filePath}: non-string or blank tools entries were ignored.`);
		}
		if (Array.isArray(fm.agents) && fm.agents.some((value) => typeof value !== "string")) {
			warnings.push(`${filePath}: non-string agents entries were ignored.`);
		}
		const requestedAccess = fm.access === "read" || fm.access === "write" ? fm.access : undefined;
		if (fm.access !== undefined && !requestedAccess) {
			warnings.push(`${filePath}: access must be "read" or "write"; inferred from tools.`);
		}

		const model = stringValue(fm.model);
		if (fm.model !== undefined && !model) {
			warnings.push(`${filePath}: model must be a non-empty string; ignored.`);
		}
		const thinkingValue = stringValue(fm.thinking);
		let thinking: ThinkingLevel | undefined;
		if (thinkingValue !== undefined) {
			if (isThinkingLevel(thinkingValue)) thinking = thinkingValue;
			else warnings.push(`${filePath}: thinking "${thinkingValue}" is not one of ${THINKING_LEVELS.join(", ")}; ignored.`);
		}

		const spawnNames = toList(fm.agents) ?? toList(fm.subagent_agents);
		if (fm.agents !== undefined && fm.subagent_agents !== undefined) {
			warnings.push(`${filePath}: both agents and subagent_agents are set; using agents.`);
		}
		const body = parsed.body.trim();
		if (!body) warnings.push(`${filePath}: empty role body; using the default subagent role.`);
		const description = stringValue(fm.description) ?? `Custom agent ${name}`;
		if (!stringValue(fm.description)) warnings.push(`${filePath}: missing description; using "${description}".`);

		if (spawnNames?.includes(name)) {
			warnings.push(`${filePath}: an agent cannot list itself in agents; removing "${name}".`);
		}

		const effectiveTools = toolsValue === undefined || toolsValue === null ? undefined : (tools ?? []);
		const definition: AgentDefinition = {
			name,
			label: labelFor(name),
			description,
			access: requestedAccess ?? inferAccess(effectiveTools),
			tools: effectiveTools,
			role: body,
			model,
			thinking,
			spawnAgents: (spawnNames ?? []).filter((target) => target !== name),
			source,
			filePath,
		};

		if (loaded.has(name)) {
			warnings.push(`${filePath}: duplicate agent name "${name}" in ${source} definitions; keeping the first file.`);
			continue;
		}
		loaded.set(name, definition);
	}

	return loaded;
}

/**
 * Load user definitions, then project definitions when the project is trusted.
 * Project definitions replace user definitions with the same name.
 */
export function loadAgentDefinitions(
	cwd: string,
	projectTrusted: boolean,
	options: DefinitionOptions = {},
): DefinitionSet {
	const warnings: string[] = [];
	const userDir = options.userDir ?? path.join(getAgentDir(), "agents");
	const projectDir =
		options.projectDir ?? (projectTrusted ? findProjectAgentsDir(cwd) : undefined);

	const agents = new Map<string, AgentDefinition>();
	for (const definition of loadDir(userDir, "user", warnings).values()) {
		agents.set(definition.name, definition);
	}
	if (projectDir && (options.projectTrusted ?? projectTrusted)) {
		for (const definition of loadDir(projectDir, "project", warnings).values()) {
			agents.set(definition.name, definition);
		}
	}

	const known = new Set<string>([...Object.keys(TEMPLATES), ...agents.keys()]);
	for (const definition of agents.values()) {
		for (const target of definition.spawnAgents) {
			if (!known.has(target)) {
				warnings.push(`${definition.filePath}: agents entry "${target}" is not a built-in template or loaded definition.`);
			}
		}
	}

	return { agents, warnings, projectDir };
}

/** Resolve a TaskSpec selector against definitions first, then built-in templates. */
export function resolveAgentPreset(
	spec: { agent?: string; template?: string },
	definitions?: DefinitionSet,
): AgentPreset | undefined {
	if (spec.agent && spec.template) {
		throw new Error("Use agent or template, not both.");
	}
	if (spec.agent) {
		return definitions?.agents.get(spec.agent) ?? TEMPLATES[spec.agent as keyof typeof TEMPLATES];
	}
	if (spec.template) {
		return definitions?.agents.get(spec.template) ?? TEMPLATES[spec.template as keyof typeof TEMPLATES];
	}
	return undefined;
}

export function availableAgentNames(definitions?: DefinitionSet): string[] {
	const names = new Set<string>([...Object.keys(TEMPLATES), ...(definitions?.agents.keys() ?? [])]);
	return [...names].sort();
}
