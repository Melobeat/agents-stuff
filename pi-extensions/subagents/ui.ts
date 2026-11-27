import type {
	AgentToolResult,
	ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { getMarkdownTheme, type Theme, type ThemeColor } from "@earendil-works/pi-coding-agent";
import {
	Container,
	Markdown,
	Spacer,
	Text,
	truncateToWidth,
	wrapTextWithAnsi,
	type Component,
	type Keybinding,
	type KeybindingsManager,
	type TUI,
} from "@earendil-works/pi-tui";
import type { SubagentManager } from "./manager.ts";
import {
	formatToolCall,
	formatUsageStats,
	getDisplayItems,
	getFinalOutput,
	oneLine,
	truncateChars,
} from "./format.ts";
import type { ControlDetails, QuestionDetails, Run, RunSummary, SubagentDetails } from "./types.ts";

export type ViewerAction = "message" | "cancel" | undefined;

function icon(theme: Theme, status: RunSummary["status"]): string {
	switch (status) {
		case "completed":
			return theme.fg("success", "✓");
		case "failed":
		case "aborted":
		case "cancelled":
		case "timeout":
		case "limit":
			return theme.fg("error", "✗");
		case "waiting":
			return theme.fg("accent", "?");
		case "queued":
			return theme.fg("muted", "·");
		default:
			return theme.fg("warning", "⏳");
	}
}

function statusLine(summary: RunSummary, theme: Theme): string {
	const parts = [
		`${icon(theme, summary.status)} ${theme.fg("toolTitle", theme.bold(summary.name))}`,
		theme.fg("dim", `[${summary.id}]`),
		theme.fg("muted", summary.status),
		theme.fg("dim", summary.background ? "background" : "foreground"),
		theme.fg("dim", summary.access),
	];
	if (summary.agent) parts.push(theme.fg("dim", summary.agent));
	if (summary.template) parts.push(theme.fg("dim", summary.template));
	if (summary.depth > 1) parts.push(theme.fg("dim", `d${summary.depth}${summary.parentName ? `/${summary.parentName}` : ""}`));
	if (summary.thinking) parts.push(theme.fg("dim", `thinking:${summary.thinking}`));
	if (summary.fork) parts.push(theme.fg("dim", "fork"));
	if (summary.stalled) parts.push(theme.fg("warning", "stalled"));
	return parts.join(" ");
}

function usageLine(summary: RunSummary): string {
	return formatUsageStats(summary.usage, summary.model);
}

function renderItems(items: ReturnType<typeof getDisplayItems>, theme: Theme, limit?: number): string {
	const selected = limit ? items.slice(-limit) : items;
	const skipped = limit && items.length > limit ? items.length - limit : 0;
	const lines: string[] = [];
	if (skipped > 0) lines.push(theme.fg("muted", `… ${skipped} earlier item${skipped === 1 ? "" : "s"}`));
	for (const item of selected) {
		if (item.type === "text") {
			const preview = item.text.split("\n").slice(0, 4).join("\n");
			lines.push(theme.fg("toolOutput", preview));
		} else {
			lines.push(theme.fg("muted", "→ ") + theme.fg("toolOutput", formatToolCall(item.name, item.args)));
		}
	}
	return lines.join("\n");
}

function runMessages(run: Run | undefined): unknown[] | undefined {
	return run?.session?.messages as unknown[] | undefined;
}

function childMessages(run: Run | undefined): unknown[] | undefined {
	const messages = runMessages(run);
	if (!messages) return undefined;
	const started = run?.turnStartedAt;
	if (started === undefined) return messages;
	return messages.filter((raw) => {
		const timestamp = (raw as { timestamp?: unknown }).timestamp;
		return typeof timestamp !== "number" || timestamp >= started;
	});
}

function childOutput(run: Run | undefined): string {
	return getFinalOutput(childMessages(run));
}

function renderRunExpanded(run: Run | undefined, summary: RunSummary, theme: Theme): Container {
	const container = new Container();
	container.addChild(new Text(statusLine(summary, theme), 0, 0));
	if (summary.error) container.addChild(new Text(theme.fg("error", `Error: ${summary.error}`), 0, 0));
	if (summary.question) {
		container.addChild(new Spacer(1));
		container.addChild(new Text(theme.fg("accent", "Question"), 0, 0));
		container.addChild(new Text(theme.fg("text", summary.question), 0, 0));
	}
	container.addChild(new Spacer(1));
	container.addChild(new Text(theme.fg("muted", "Task"), 0, 0));
	container.addChild(new Text(theme.fg("dim", summary.task), 0, 0));
	container.addChild(new Spacer(1));
	container.addChild(new Text(theme.fg("muted", "Context"), 0, 0));
	container.addChild(new Text(theme.fg("dim", truncateChars(summary.context, 4000)), 0, 0));
	container.addChild(new Spacer(1));
	container.addChild(new Text(theme.fg("muted", "Role"), 0, 0));
	container.addChild(new Text(theme.fg("dim", truncateChars(summary.role, 1500)), 0, 0));
	if (summary.warnings.length > 0) {
		container.addChild(new Spacer(1));
		container.addChild(new Text(theme.fg("warning", `Warnings: ${summary.warnings.join(" | ")}`), 0, 0));
	}

	const items = getDisplayItems(childMessages(run));
	const messagesOutput = childOutput(run);
	const output = summary.output || messagesOutput;
	if (items.length > 0) {
		container.addChild(new Spacer(1));
		container.addChild(new Text(theme.fg("muted", "Activity"), 0, 0));
		container.addChild(new Text(renderItems(items, theme), 0, 0));
	}
	if (output && output !== messagesOutput) {
		container.addChild(new Spacer(1));
		container.addChild(new Text(theme.fg("muted", "Output"), 0, 0));
		container.addChild(new Markdown(output, 0, 0, getMarkdownTheme()));
	}
	if (summary.files.length > 0) {
		container.addChild(new Spacer(1));
		container.addChild(new Text(theme.fg("muted", `Files: ${summary.files.join(", ")}`), 0, 0));
	}
	const usage = usageLine(summary);
	if (usage) {
		container.addChild(new Spacer(1));
		container.addChild(new Text(theme.fg("dim", usage), 0, 0));
	}
	return container;
}

function renderRunCollapsed(run: Run | undefined, summary: RunSummary, theme: Theme): Text {
	let text = statusLine(summary, theme);
	if (summary.error) {
		text += `\n${theme.fg("error", `Error: ${summary.error}`)}`;
		return new Text(text, 0, 0);
	}
	const items = getDisplayItems(childMessages(run));
	const output = summary.output || childOutput(run);
	const activity = items.filter(
		(item) => item.type === "toolCall" || item.text.trim() !== output.trim(),
	);
	if (activity.length > 0) {
		text += `\n${renderItems(activity, theme, 4)}`;
	} else if (summary.lastActivity) {
		text += `\n${theme.fg("dim", summary.lastActivity)}`;
	}
	if (output) {
		text += `\n${theme.fg("toolOutput", truncateChars(output, 1200, "Output"))}`;
	}
	const usage = usageLine(summary);
	if (usage) text += `\n${theme.fg("dim", usage)}`;
	return new Text(text, 0, 0);
}

export function renderSubagentCall(args: any, theme: Theme): Component {
	const tasks: any[] = Array.isArray(args?.tasks) ? args.tasks : [];
	let text = `${theme.fg("toolTitle", theme.bold("subagent"))} ${theme.fg("accent", `${tasks.length} task${tasks.length === 1 ? "" : "s"}`)}`;
	for (const task of tasks.slice(0, 4)) {
		const name = task?.name || task?.agent || task?.template || "agent";
		const mode = task?.background ? "bg" : "fg";
		const access = task?.access ?? "read";
		const preview = oneLine(task?.task ?? "", 70);
		text += `\n  ${theme.fg("dim", mode)} ${theme.fg("accent", name)} ${theme.fg("muted", access)} ${theme.fg("dim", preview)}`;
	}
	if (tasks.length > 4) text += `\n  ${theme.fg("muted", `… +${tasks.length - 4} more`)}`;
	return new Text(text, 0, 0);
}

export function renderSubagentResult(
	result: AgentToolResult<unknown>,
	options: ToolRenderResultOptions,
	theme: Theme,
	manager: SubagentManager,
): Component {
	const details = result.details as SubagentDetails | undefined;
	if (!details || details.runs.length === 0) {
		const text = result.content[0];
		return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
	}
	if (details.runs.length === 1) {
		const summary = details.runs[0]!;
		const run = manager.getRun(summary.id);
		return options.expanded ? renderRunExpanded(run, summary, theme) : renderRunCollapsed(run, summary, theme);
	}
	if (options.expanded) {
		const container = new Container();
		container.addChild(
			new Text(
				`${theme.fg("toolTitle", theme.bold("subagents"))} ${theme.fg("muted", `${details.runs.length} runs`)}`,
				0,
				0,
			),
		);
		for (const summary of details.runs) {
			container.addChild(new Spacer(1));
			container.addChild(renderRunExpanded(manager.getRun(summary.id), summary, theme));
		}
		return container;
	}
	const lines = [`${theme.fg("toolTitle", theme.bold("subagents"))} ${theme.fg("muted", `${details.runs.length} runs`)}`];
	for (const summary of details.runs) {
		const run = manager.getRun(summary.id);
		lines.push(renderRunCollapsed(run, summary, theme).render(10_000).join("\n"));
	}
	return new Text(lines.join("\n"), 0, 0);
}

export function renderControlCall(args: any, theme: Theme): Component {
	const action = args?.action ?? "?";
	const id = args?.id ? theme.fg("dim", ` [${args.id}]`) : "";
	return new Text(`${theme.fg("toolTitle", theme.bold("subagent_control"))} ${theme.fg("accent", action)}${id}`, 0, 0);
}

export function renderControlResult(
	result: AgentToolResult<unknown>,
	options: ToolRenderResultOptions,
	theme: Theme,
): Component {
	const details = result.details as ControlDetails | undefined;
	if (!details || details.runs.length === 0) {
		const text = result.content[0];
		return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
	}
	const lines = [
		`${theme.fg("toolTitle", theme.bold("subagent_control"))} ${theme.fg("accent", details.action)} ${theme.fg("muted", `${details.runs.length} run${details.runs.length === 1 ? "" : "s"}`)}`,
	];
	for (const summary of details.runs) {
		lines.push(
			`${icon(theme, summary.status)} ${theme.fg("toolTitle", summary.name)} ${theme.fg("dim", `[${summary.id}]`)} ${theme.fg("muted", summary.status)}${summary.lastActivity ? theme.fg("dim", ` · ${oneLine(summary.lastActivity, 60)}`) : ""}`,
		);
		if (options.expanded) {
			if (summary.error) lines.push(theme.fg("error", `  Error: ${summary.error}`));
			if (summary.output) lines.push(theme.fg("toolOutput", truncateChars(summary.output, 4000)));
		}
	}
	return new Text(lines.join("\n"), 0, 0);
}

export function renderCompletion(message: any, options: { expanded: boolean; outputPad: number }, theme: Theme): Component {
	const summary = message.details as RunSummary | undefined;
	const content = typeof message.content === "string" ? message.content : "";
	const header = summary
		? `${icon(theme, summary.status)} ${theme.fg("toolTitle", theme.bold(summary.name))} ${theme.fg("dim", `[${summary.id}]`)} ${theme.fg("muted", summary.status)}`
		: theme.fg("accent", "Subagent complete");
	const pad = options.outputPad ?? 0;
	if (options.expanded) {
		const container = new Container();
		container.addChild(new Text(header, pad, 0));
		container.addChild(new Text(content, pad, 0));
		if (summary?.usage) {
			const usage = usageLine(summary);
			if (usage) container.addChild(new Text(theme.fg("dim", usage), pad, 0));
		}
		return container;
	}
	const preview = content.split("\n").slice(0, 6).join("\n");
	return new Text(`${header}\n${theme.fg("toolOutput", preview)}`, pad, 0);
}

export function renderQuestion(message: any, options: { expanded: boolean; outputPad: number }, theme: Theme): Component {
	const details = message.details as QuestionDetails | undefined;
	const content = typeof message.content === "string" ? message.content : "";
	const header = details
		? `${theme.fg("accent", theme.bold("Question"))} ${theme.fg("toolTitle", details.name)} ${theme.fg("dim", `[${details.runId}]`)}${details.parentName ? theme.fg("dim", ` · child of ${details.parentName}`) : ""}`
		: theme.fg("accent", "Subagent question");
	const pad = options.outputPad ?? 0;
	if (options.expanded) {
		const container = new Container();
		container.addChild(new Text(header, pad, 0));
		container.addChild(new Text(content, pad, 0));
		return container;
	}
	const preview = content.split("\n").slice(0, 8).join("\n");
	return new Text(`${header}\n${theme.fg("toolOutput", preview)}`, pad, 0);
}

export class RunViewer implements Component {
	private scroll = 0;
	private cachedWidth: number | undefined;
	private cachedLines: string[] | undefined;
	private readonly interval: ReturnType<typeof setInterval>;
	private lastMessageCount = 0;
	private lastStatus = "";

	private readonly run: Run;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly done: (action: ViewerAction) => void;

	constructor(
		run: Run,
		tui: TUI,
		theme: Theme,
		keybindings: KeybindingsManager,
		done: (action: ViewerAction) => void,
	) {
		this.run = run;
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.done = done;
		this.lastMessageCount = this.run.session?.messages.length ?? 0;
		this.lastStatus = this.run.summary.status;
		this.interval = setInterval(() => {
			const count = this.run.session?.messages.length ?? 0;
			const status = this.run.summary.status;
			if (count === this.lastMessageCount && status === this.lastStatus) return;
			this.lastMessageCount = count;
			this.lastStatus = status;
			this.invalidate();
			this.tui.requestRender();
		}, 500);
		this.interval.unref?.();
	}

	handleInput(data: string): void {
		if (
			this.keybindings.matches(data, "tui.select.cancel") ||
			this.keybindings.matches(data, "app.clear")
		) {
			this.done(undefined);
			return;
		}
		if (data === "m") {
			this.done("message");
			return;
		}
		if (data === "x") {
			this.done("cancel");
			return;
		}
		const page = this.viewportHeight();
		if (this.keybindings.matches(data, "tui.select.up")) this.scroll = Math.max(0, this.scroll - 1);
		else if (this.keybindings.matches(data, "tui.select.down")) this.scroll += 1;
		else if (this.keybindings.matches(data, "tui.select.pageUp"))
			this.scroll = Math.max(0, this.scroll - page);
		else if (this.keybindings.matches(data, "tui.select.pageDown")) this.scroll += page;
		else if (this.keybindings.matches(data, "tui.editor.cursorLineStart")) this.scroll = 0;
		else if (this.keybindings.matches(data, "tui.editor.cursorLineEnd"))
			this.scroll = Number.MAX_SAFE_INTEGER;
		else return;
		this.invalidate();
		this.tui.requestRender();
	}

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
		const th = this.theme;
		const s = this.run.summary;
		const lines: string[] = [];
		lines.push("");
		lines.push(truncateToWidth(statusLine(s, th), width));
		const usage = usageLine(s);
		if (usage) lines.push(truncateToWidth(th.fg("dim", usage), width));
		lines.push(truncateToWidth(th.fg("borderMuted", "─".repeat(width)), width));

		const add = (text: string, color: ThemeColor = "text") => {
			for (const line of text.split("\n")) {
				for (const wrapped of wrapTextWithAnsi(line, Math.max(10, width - 2))) {
					lines.push(truncateToWidth(`  ${th.fg(color, wrapped)}`, width));
				}
			}
		};

		add(`Task: ${s.task}`, "text");
		add(`Context: ${truncateChars(s.context, 3000)}`, "dim");
		if (s.warnings.length > 0) add(`Warnings: ${s.warnings.join(" | ")}`, "warning");
		if (s.error) add(`Error: ${s.error}`, "error");
		lines.push(truncateToWidth(th.fg("borderMuted", "─".repeat(width)), width));

		const messages = runMessages(this.run) ?? [];
		for (const raw of messages) {
			const message = raw as any;
			const role = message?.role;
			if (role === "user") {
				const text = Array.isArray(message.content)
					? message.content
							.filter((part: any) => part?.type === "text")
							.map((part: any) => part.text)
							.join("\n")
					: String(message.content ?? "");
				add(`You: ${truncateChars(text, 3000)}`, "muted");
			} else if (role === "assistant") {
				const content = Array.isArray(message.content) ? message.content : [];
				for (const part of content) {
					if (part?.type === "text" && part.text?.trim()) add(part.text, "text");
					else if (part?.type === "toolCall") {
						add(`→ ${formatToolCall(part.name, part.arguments ?? part.args ?? {})}`, "muted");
					}
				}
			} else if (role === "toolResult") {
				const text = Array.isArray(message.content)
					? message.content
							.filter((part: any) => part?.type === "text")
							.map((part: any) => part.text)
							.join("\n")
					: String(message.content ?? "");
				add(`← ${message.toolName ?? "tool"}: ${truncateChars(text, 1200)}`, message.isError ? "error" : "dim");
			}
		}

		const messagesOutput = childOutput(this.run);
		const output = s.output || messagesOutput;
		if (output && output !== messagesOutput) {
			lines.push(truncateToWidth(th.fg("borderMuted", "─".repeat(width)), width));
			add(`Output:\n${output}`, "toolOutput");
		}
		if (s.files.length > 0) add(`Files: ${s.files.join(", ")}`, "dim");
		lines.push(truncateToWidth(th.fg("borderMuted", "─".repeat(width)), width));
		const scrollKeys = [
			this.keyLabel("tui.select.up"),
			this.keyLabel("tui.select.down"),
		]
			.filter(Boolean)
			.join("/");
		const hint = (key: string, description: string) =>
			key
				? `${th.fg("dim", key)} ${th.fg("muted", description)}`
				: th.fg("muted", description);
		lines.push(
			truncateToWidth(
				[
					hint(scrollKeys, "scroll"),
					hint("m", s.status === "waiting" ? "answer" : "message"),
					hint("x", "stop"),
					hint(this.keyLabel("tui.select.cancel"), "close"),
				].join(th.fg("dim", " · ")),
				width,
			),
		);

		this.cachedWidth = width;
		this.cachedLines = lines;
		this.clampScroll();
		return this.window(lines);
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	dispose(): void {
		clearInterval(this.interval);
	}

	private viewportHeight(): number {
		return Math.max(3, Math.floor(this.tui.terminal.rows * 0.8) - 2);
	}

	private keyLabel(...ids: Keybinding[]): string {
		return ids.flatMap((id) => this.keybindings.getKeys(id)).join("/");
	}

	private clampScroll(): void {
		if (!this.cachedLines) return;
		const viewport = this.viewportHeight();
		const max = Math.max(0, this.cachedLines.length - viewport);
		this.scroll = Math.max(0, Math.min(this.scroll, max));
	}

	private window(lines: string[]): string[] {
		const viewport = this.viewportHeight();
		const start = Math.max(0, Math.min(this.scroll, Math.max(0, lines.length - viewport)));
		const visible = lines.slice(start, start + viewport);
		return visible.length > 0 ? visible : [""];
	}
}
