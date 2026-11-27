/**
 * Subagents — model-authored, isolated child agents for pi.
 *
 * The main model creates a bounded specification inline (named agent or role,
 * tools, context, foreground/background) and runs it through `subagent`.
 * Foreground tasks block and return their report. Background tasks keep running
 * in this pi session and notify the parent when they finish. `subagent_control`
 * lists, waits for, steers, resumes, answers, or cancels them.
 *
 * Reusable definitions live in ~/.pi/agent/agents/*.md and trusted
 * <cwd>/.pi/agents/*.md. Config: ~/.pi/agent/subagents.json
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { loadConfigWithWarnings } from "./config.ts";
import { SubagentManager } from "./manager.ts";
import { SUBAGENT_POLICY, SUBAGENT_SECTION } from "./prompts.ts";
import { createControlTool, createSubagentTool } from "./tools.ts";
import {
	renderCompletion,
	renderQuestion,
	RunViewer,
	type ViewerAction,
} from "./ui.ts";

export default function (pi: ExtensionAPI) {
	const { config, warnings } = loadConfigWithWarnings();
	const manager = new SubagentManager(pi, config);
	let configWarned = false;

	pi.on("session_start", async (_event, ctx) => {
		manager.bind(ctx);
		if (configWarned) return;
		configWarned = true;
		for (const warning of warnings) {
			try {
				ctx.ui.notify(warning, "warning");
			} catch {
				// No UI in this mode; the warning is not critical.
			}
		}
	});

	pi.on("session_shutdown", async () => {
		manager.dispose();
	});

	pi.on("before_agent_start", async (event) => {
		const selected = event.systemPromptOptions.selectedTools;
		if (selected.includes("subagent")) {
			event.systemPromptOptions.sections[SUBAGENT_SECTION] = SUBAGENT_POLICY;
		} else {
			delete event.systemPromptOptions.sections[SUBAGENT_SECTION];
		}
	});

	pi.registerMessageRenderer("subagent-complete", (message, options, theme) =>
		renderCompletion(message, options, theme),
	);
	pi.registerMessageRenderer("subagent-question", (message, options, theme) =>
		renderQuestion(message, options, theme),
	);

	pi.registerTool(createSubagentTool(manager, undefined, () => pi.getActiveTools()));
	pi.registerTool(createControlTool(manager));

	pi.registerCommand("subagents", {
		description: "Inspect, message, answer, or stop subagents",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("/subagents requires TUI mode", "error");
				return;
			}
			const runs = manager.listRuns();
			if (runs.length === 0) {
				ctx.ui.notify("No subagents yet. Ask the model to delegate a task.", "info");
				return;
			}

			const labels = runs.map((run) => {
				const s = run.summary;
				const mark =
					s.status === "completed"
						? "✓"
						: s.status === "failed" ||
								s.status === "aborted" ||
								s.status === "cancelled" ||
								s.status === "timeout" ||
								s.status === "limit"
							? "✗"
							: s.status === "waiting"
								? "?"
								: s.status === "queued"
									? "·"
									: "⏳";
				const nesting = s.depth > 1 ? ` · d${s.depth}${s.parentName ? `/${s.parentName}` : ""}` : "";
				const stalled = s.stalled ? " · stalled" : "";
				return `${mark} ${s.name} [${s.id}] ${s.status}${nesting}${stalled} · ${s.background ? "bg" : "fg"} · ${s.access} · ${s.task.replace(/\s+/g, " ").slice(0, 50)}`;
			});
			const byLabel = new Map(labels.map((label, index) => [label, runs[index]!]));
			const selected = await ctx.ui.select("Subagents", labels);
			const run = selected ? byLabel.get(selected) : undefined;
			if (!run) return;

			const action = await ctx.ui.custom<ViewerAction>(
				(tui, theme, keybindings, done) => new RunViewer(run, tui, theme, keybindings, done),
				{
					overlay: true,
					overlayOptions: { width: "92%", maxHeight: "88%" },
				},
			);

			if (action === "message") {
				const waiting = run.summary.status === "waiting";
				const message = await ctx.ui.input(
					waiting
						? `Answer ${run.summary.name} [${run.summary.id}]`
						: `Message ${run.summary.name} [${run.summary.id}]`,
					waiting
						? "The child is paused on a question..."
						: run.summary.status === "running"
							? "Steer at the next turn boundary..."
							: "Start another turn...",
				);
				if (!message?.trim()) return;
				try {
					const result = await manager.sendMessage(run.summary.id, message.trim());
					ctx.ui.notify(result, "info");
				} catch (error) {
					ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
				}
			} else if (action === "cancel") {
				if (
					run.summary.status !== "queued" &&
					run.summary.status !== "running" &&
					run.summary.status !== "waiting"
				) {
					ctx.ui.notify("That subagent is not running.", "info");
					return;
				}
				const confirmed = await ctx.ui.confirm(
					"Stop subagent?",
					`Stop ${run.summary.name} [${run.summary.id}]?`,
				);
				if (!confirmed) return;
				try {
					await manager.cancelRun(run.summary.id);
					ctx.ui.notify(`Stopped ${run.summary.name}.`, "info");
				} catch (error) {
					ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
				}
			}
		},
	});
}
