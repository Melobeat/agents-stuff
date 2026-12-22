import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { Config } from "./types.ts";

export const DEFAULT_CONFIG: Config = {
	maxConcurrent: 4,
	maxTasksPerCall: 8,
	// A model step is one request plus its tool calls. Review-sized work routinely
	// needs 40-80 steps, so a low cap kills useful runs mid-investigation.
	maxTurns: 80,
	maxDurationMs: 15 * 60 * 1000,
	forkMaxTokens: 100_000,
	retainedSessions: 20,
	maxOutputChars: 30_000,
	maxCompletionChars: 8_000,
	maxCombinedChars: 120_000,
	// Root tasks are depth 1. Depth 2 lets a worker spawn a scout/reviewer.
	maxDepth: 2,
	stallAfterMs: 120_000,
	questionTimeoutMs: 10 * 60 * 1000,
	startupTimeoutMs: 30_000,
	// Empty means every model available to the parent is allowed.
	allowedModels: [],
	contextRetirement: true,
	retainedResults: 100,
};

type NumericConfigKey = Exclude<keyof Config, "allowedModels" | "contextRetirement">;

/** Hard bounds applied to numeric values read from subagents.json. */
export const CONFIG_BOUNDS: Record<
	NumericConfigKey,
	{ min: number; max: number }
> = {
	maxConcurrent: { min: 1, max: 32 },
	maxTasksPerCall: { min: 1, max: 64 },
	maxTurns: { min: 1, max: 500 },
	maxDurationMs: { min: 1_000, max: 7_200_000 },
	forkMaxTokens: { min: 1_000, max: 2_000_000 },
	retainedSessions: { min: 1, max: 200 },
	maxOutputChars: { min: 1_000, max: 1_000_000 },
	maxCompletionChars: { min: 200, max: 100_000 },
	maxCombinedChars: { min: 1_000, max: 2_000_000 },
	maxDepth: { min: 1, max: 4 },
	stallAfterMs: { min: 10_000, max: 3_600_000 },
	questionTimeoutMs: { min: 10_000, max: 3_600_000 },
	startupTimeoutMs: { min: 1_000, max: 300_000 },
	retainedResults: { min: 1, max: 1_000 },
};

export const CONFIG_PATH = path.join(getAgentDir(), "subagents.json");

export interface ConfigLoad {
	config: Config;
	warnings: string[];
}

function readNumber(key: NumericConfigKey, raw: unknown, warnings: string[]): number {
	const fallback = DEFAULT_CONFIG[key];
	if (raw === undefined) return fallback;
	const { min, max } = CONFIG_BOUNDS[key];
	if (typeof raw !== "number" || !Number.isFinite(raw)) {
		warnings.push(`subagents.json: ${key} must be a number; using ${fallback}.`);
		return fallback;
	}
	const floored = Math.floor(raw);
	const clamped = Math.min(max, Math.max(min, floored));
	if (clamped !== raw) {
		const reason =
			raw < min || raw > max ? `is outside ${min}..${max}` : "is not an integer";
		warnings.push(`subagents.json: ${key} ${raw} ${reason}; using ${clamped}.`);
	}
	return clamped;
}

function readBoolean(key: "contextRetirement", raw: unknown, warnings: string[]): boolean {
	const fallback = DEFAULT_CONFIG[key];
	if (raw === undefined) return fallback;
	if (typeof raw !== "boolean") {
		warnings.push(`subagents.json: ${key} must be a boolean; using ${fallback}.`);
		return fallback;
	}
	return raw;
}

function readAllowedModels(raw: unknown, warnings: string[]): string[] {
	if (raw === undefined) return [...DEFAULT_CONFIG.allowedModels];
	if (!Array.isArray(raw)) {
		warnings.push("subagents.json: allowedModels must be an array of model patterns; using [].");
		return [];
	}
	const values = raw
		.filter((value): value is string => typeof value === "string")
		.map((value) => value.trim())
		.filter(Boolean);
	if (values.length !== raw.length) {
		warnings.push("subagents.json: allowedModels contains non-string entries; those entries were ignored.");
	}
	return [...new Set(values)];
}

export function loadConfigWithWarnings(configPath: string = CONFIG_PATH): ConfigLoad {
	const warnings: string[] = [];
	let raw: unknown;
	try {
		if (!fs.existsSync(configPath)) return { config: { ...DEFAULT_CONFIG }, warnings };
		raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
	} catch {
		warnings.push("subagents.json could not be parsed; using defaults.");
		return { config: { ...DEFAULT_CONFIG }, warnings };
	}

	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		warnings.push("subagents.json must contain a JSON object; using defaults.");
		return { config: { ...DEFAULT_CONFIG }, warnings };
	}

	const r = raw as Record<string, unknown>;
	for (const key of Object.keys(r)) {
		if (!(key in DEFAULT_CONFIG)) warnings.push(`subagents.json: unknown key "${key}" ignored.`);
	}

	const config = {} as Config;
	for (const key of Object.keys(DEFAULT_CONFIG) as Array<keyof Config>) {
		if (key === "allowedModels") {
			config.allowedModels = readAllowedModels(r[key], warnings);
		} else if (key === "contextRetirement") {
			config.contextRetirement = readBoolean(key, r[key], warnings);
		} else {
			config[key] = readNumber(key, r[key], warnings);
		}
	}
	return { config, warnings };
}

export function loadConfig(configPath: string = CONFIG_PATH): Config {
	return loadConfigWithWarnings(configPath).config;
}
