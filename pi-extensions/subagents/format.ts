import { homedir } from "node:os";
import { formatReadLineRange } from "@earendil-works/pi-coding-agent";
import type { DisplayItem, RunStatus, UsageStats } from "./types.ts";

function sliceHead(text: string, maxUnits: number): string {
	if (maxUnits <= 0) return "";
	if (text.length <= maxUnits) return text;
	let end = maxUnits;
	const code = text.charCodeAt(end - 1);
	// Keep surrogate pairs together.
	if (code >= 0xd800 && code <= 0xdbff) end -= 1;
	return text.slice(0, end);
}

export function truncateChars(text: string, maxChars: number, label = "Output"): string {
	const limit = Math.max(0, Math.floor(maxChars));
	if (text.length <= limit) return text;
	if (limit === 0) return "";
	const suffixFor = (headLength: number) =>
		`\n\n[${label} truncated: ${text.length - headLength} characters omitted]`;
	// The suffix grows with the omitted count, so start from the longest head that
	// leaves room for the shortest suffix and back off only when it is too long.
	let headLength = Math.min(text.length - 1, Math.max(0, limit - suffixFor(text.length - 1).length));
	while (headLength > 0 && headLength + suffixFor(headLength).length > limit) headLength -= 1;
	const head = sliceHead(text, headLength);
	const result = `${head}${suffixFor(head.length)}`;
	if (result.length <= limit) return result;
	// Tiny budgets cannot fit the full suffix; keep a bounded head plus an ellipsis.
	const marker = "…";
	if (limit === 1) return marker;
	const shortHead = sliceHead(text, limit - 1);
	return shortHead ? `${shortHead}${marker}` : marker;
}

export function formatTokens(count: number): string {
	if (!count) return "0";
	if (count < 1000) return `${count}`;
	if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1_000_000).toFixed(1)}M`;
}

export function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "0s";
	const seconds = Math.floor(ms / 1000);
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m${seconds % 60 ? ` ${seconds % 60}s` : ""}`;
	const hours = Math.floor(minutes / 60);
	return `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`;
}

export function formatUsageStats(usage: UsageStats, model?: string, contextWindow?: number): string {
	const parts: string[] = [];
	if (usage.turns) parts.push(`${usage.turns} turn${usage.turns === 1 ? "" : "s"}`);
	if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
	if (usage.contextTokens) {
		const windowNote =
			contextWindow && contextWindow > 0
				? `/${formatTokens(contextWindow)} (${Math.round((usage.contextTokens / contextWindow) * 100)}%)`
				: "";
		parts.push(`ctx:${formatTokens(usage.contextTokens)}${windowNote}`);
	}
	if (model) parts.push(model);
	return parts.join(" ");
}

export type StatusTone = "success" | "error" | "accent" | "muted" | "warning";

export function statusIcon(
	status: RunStatus,
	paint?: (tone: StatusTone, symbol: string) => string,
): string {
	let tone: StatusTone;
	let symbol: string;
	switch (status) {
		case "completed":
			tone = "success";
			symbol = "✓";
			break;
		case "failed":
		case "aborted":
		case "cancelled":
		case "timeout":
		case "limit":
			tone = "error";
			symbol = "✗";
			break;
		case "waiting":
			tone = "accent";
			symbol = "?";
			break;
		case "queued":
			tone = "muted";
			symbol = "·";
			break;
		default:
			tone = "warning";
			symbol = "⏳";
	}
	return paint ? paint(tone, symbol) : symbol;
}

export function getFinalOutput(messages: readonly unknown[] | undefined): string {
	if (!messages) return "";
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i] as any;
		if (message?.role !== "assistant") continue;
		const content = Array.isArray(message.content) ? message.content : [];
		const text = content
			.filter((part: any) => part?.type === "text" && typeof part.text === "string")
			.map((part: any) => part.text)
			.join("\n")
			.trim();
		if (text) return text;
	}
	return "";
}

export function getDisplayItems(messages: readonly unknown[] | undefined): DisplayItem[] {
	const items: DisplayItem[] = [];
	if (!messages) return items;
	for (const raw of messages) {
		const message = raw as any;
		if (message?.role !== "assistant") continue;
		const content = Array.isArray(message.content) ? message.content : [];
		for (const part of content) {
			if (part?.type === "text" && typeof part.text === "string" && part.text.trim()) {
				items.push({ type: "text", text: part.text });
			} else if (part?.type === "toolCall" && typeof part.name === "string") {
				items.push({
					type: "toolCall",
					name: part.name,
					args: (part.arguments ?? part.args ?? {}) as Record<string, unknown>,
				});
			}
		}
	}
	return items;
}

function shortenPath(value: string): string {
	const home = homedir();
	return home && value.startsWith(home) ? `~${value.slice(home.length)}` : value;
}

function fileArg(args: Record<string, unknown>): string | undefined {
	const value = args.file_path ?? args.path;
	return typeof value === "string" ? value : undefined;
}

function pathArg(args: Record<string, unknown>, fallback = "."): string {
	return typeof args.path === "string" ? args.path : fallback;
}

export function formatToolCall(name: string, args: Record<string, unknown>): string {
	switch (name) {
		case "bash": {
			const command = typeof args.command === "string" ? args.command : "...";
			return `$ ${command.length > 80 ? `${command.slice(0, 80)}...` : command}`;
		}
		case "read": {
			const file = fileArg(args) ?? "...";
			return `read ${shortenPath(file)}${formatReadLineRange(args.offset, args.limit)}`;
		}
		case "write":
		case "edit": {
			const file = fileArg(args) ?? "...";
			return `${name} ${shortenPath(file)}`;
		}
		case "ls":
			return `ls ${shortenPath(pathArg(args))}`;
		case "find":
			return `find ${args.pattern ?? "*"} in ${shortenPath(pathArg(args))}`;
		case "grep":
			return `grep /${args.pattern ?? ""}/ in ${shortenPath(pathArg(args))}`;
		default:
			return `${name} ${JSON.stringify(args).slice(0, 100)}`;
	}
}

export function oneLine(text: string, max = 120): string {
	return text.replace(/\s+/g, " ").trim().slice(0, max);
}
