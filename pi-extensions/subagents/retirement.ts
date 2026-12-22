import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SubagentManager } from "./manager.ts";
import type { Run } from "./types.ts";

export const RETIRED_ENTRY_TYPE = "subagent-context-retired";
export const RETIRED_MESSAGE_TYPE = "subagent-context-retired";
export const OVERFLOW_MESSAGE_TYPE = "subagent-context-overflow";

/**
 * Prompt-cache invariant: retirement guidance is durable and appended, never a
 * per-request system-prompt suffix. The context hook bridges queued guidance at
 * most once if the durable message has not reached the next request yet.
 */
export function buildRetirementGuidance(run: Run): string {
	return (
		`Context pressure has retired this subagent session (${run.summary.name} [${run.summary.id}]). ` +
		"Do not start new work or spawn or control new agents. Finish the current coherent operation and produce a self-contained handoff: " +
		"what was done, files and symbols touched, validation run, remaining work, and the next concrete steps. " +
		"A fresh subagent can continue from that handoff with a new session."
	);
}

function isRetirementMessage(message: unknown, runId: string): boolean {
	if (!message || typeof message !== "object") return false;
	const value = message as {
		role?: unknown;
		customType?: unknown;
		details?: { runId?: unknown };
	};
	if (value.role !== "custom" || value.customType !== RETIRED_MESSAGE_TYPE) return false;
	return value.details?.runId === undefined || value.details.runId === runId;
}

export function installRetirementHooks(pi: ExtensionAPI, manager: SubagentManager, run: Run): void {
	const enabled = () => manager.getConfig().contextRetirement !== false;

	pi.on("session_before_compact", async (event) => {
		if (!enabled()) return;
		if (event.reason === "manual") return;
		if (event.reason === "threshold") {
			if (!run.retired) {
				run.retired = true;
				run.summary.retired = true;
				run.retirementGuidance = buildRetirementGuidance(run);
				if (!run.retirementEntryAppended) {
					run.retirementEntryAppended = true;
					try {
						pi.appendEntry(RETIRED_ENTRY_TYPE, { runId: run.summary.id });
					} catch {
						// Persistence of the marker must not prevent retirement.
					}
				}
				run.retirementBridgePending = true;
				manager.markRunRetired(run);
				try {
					pi.sendMessage(
						{
							customType: RETIRED_MESSAGE_TYPE,
							content: run.retirementGuidance,
							display: false,
							details: { runId: run.summary.id },
						},
						{ triggerTurn: false },
					);
				} catch {
					// The one-shot context bridge still delivers the guidance.
				}
			}
			return { cancel: true };
		}
		if (event.reason === "overflow") {
			if (!run.overflowReminderShown) {
				run.overflowReminderShown = true;
				try {
					pi.appendEntry("subagent-context-overflow", { runId: run.summary.id });
				} catch {
					// ignore
				}
				if (!run.retired) {
					const reminder =
						"Context overflow triggered compaction; recovery is allowed. Keep the current operation coherent and return a self-contained handoff if context pressure continues.";
					try {
						pi.sendMessage(
							{
								customType: OVERFLOW_MESSAGE_TYPE,
								content: reminder,
								display: false,
								details: { runId: run.summary.id },
							},
							{ triggerTurn: false },
						);
					} catch {
						// ignore
					}
				}
			}
			return undefined;
		}
	});

	pi.on("session_compact_failed", async (event) => {
		if (event.reason === "overflow") run.retirementBridgePending = false;
	});

	pi.on("agent_settled", async () => {
		run.retirementBridgePending = false;
	});

	pi.on("context", async (event) => {
		if (!enabled() || !run.retirementBridgePending) return;
		run.retirementBridgePending = false;
		if (!run.retirementGuidance) return;
		if (event.messages.some((message) => isRetirementMessage(message, run.summary.id))) return;
		const message = {
			role: "custom",
			customType: RETIRED_MESSAGE_TYPE,
			content: run.retirementGuidance,
			display: false,
			details: { runId: run.summary.id },
			timestamp: Date.now(),
		};
		return { messages: [...event.messages, message as never] };
	});

	pi.on("tool_call", async (event) => {
		if (!enabled() || !run.retired) return;
		if (event.toolName === "subagent" || event.toolName === "subagent_control") {
			return {
				block: true,
				reason:
					"This subagent session is retired after context compaction; do not start new work or spawn or control subagents. Finish the current operation and return a self-contained handoff for a fresh subagent.",
			};
		}
	});
}
