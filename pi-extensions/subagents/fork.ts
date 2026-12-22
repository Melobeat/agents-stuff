import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionManager } from "@earendil-works/pi-coding-agent";

type AppendableMessage = Parameters<SessionManager["appendMessage"]>[0];

const PROTECTED_RECENT_TOOL_RESULTS = 2;
const TOOL_RESULT_PLACEHOLDER = "[older tool result omitted to fit fork context budget]";

export function estimateTokens(value: unknown): number {
	const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
	return Math.ceil(text.length / 4);
}

export function estimateMessageTokens(messages: readonly AgentMessage[]): number {
	return estimateTokens(messages);
}

/**
 * Shrink older tool-result bodies while preserving message order, assistant text,
 * and call/result pairing. Recent tool results stay intact; if the remaining
 * payload is still over budget the caller fails with the normal fork-cap error.
 */
export function slimForkMessages(
	messages: readonly AgentMessage[],
	maxTokens: number,
): { messages: AgentMessage[]; slimmed: number; changed: boolean } {
	// Normalize first so invalid unpaired calls/results never survive slimming.
	const result = buildForkMessages(messages);
	let tokens = estimateMessageTokens(result);
	if (tokens <= maxTokens) return { messages: result, slimmed: 0, changed: false };

	const toolResultIndices: number[] = [];
	result.forEach((message, index) => {
		if (message.role === "toolResult") toolResultIndices.push(index);
	});
	const protectCount =
		toolResultIndices.length <= 1
			? toolResultIndices.length
			: Math.min(PROTECTED_RECENT_TOOL_RESULTS, toolResultIndices.length - 1);
	const candidates = toolResultIndices.slice(0, toolResultIndices.length - protectCount);
	let slimmed = 0;
	for (const index of candidates) {
		if (tokens <= maxTokens) break;
		const original = result[index] as Extract<AgentMessage, { role: "toolResult" }>;
		const replacement = {
			...original,
			content: [{ type: "text" as const, text: TOOL_RESULT_PLACEHOLDER }],
			details: undefined,
		} as AgentMessage;
		const next = [...result];
		next[index] = replacement;
		const nextTokens = estimateMessageTokens(next);
		if (nextTokens < tokens) {
			result[index] = replacement;
			tokens = nextTokens;
			slimmed += 1;
		}
	}
	return { messages: result, slimmed, changed: slimmed > 0 };
}

/**
 * Turn a projected parent transcript into a valid child transcript.
 *
 * Projected context can contain system messages that declare the parent's tools and
 * prompt, a trailing assistant message whose tool call is still in flight, and tool
 * results whose assistant message was dropped. None of those are valid in the child.
 */
export function buildForkMessages(messages: readonly AgentMessage[]): AgentMessage[] {
	const kept = messages.filter((message) => message.role !== "system");

	const resultIds = new Set<string>();
	for (const message of kept) {
		if (message.role === "toolResult") resultIds.add(message.toolCallId);
	}

	const callIds = new Set<string>();
	const retained: AgentMessage[] = [];
	for (const message of kept) {
		if (message.role === "assistant") {
			const calls = message.content.filter((part) => part.type === "toolCall");
			const unanswered = calls.filter((call) => !resultIds.has(call.id));
			if (unanswered.length > 0) {
				// Preserve the assistant's text and any paired tool calls; drop only
				// the in-flight calls that have no result yet.
				const content = message.content.filter(
					(part) => part.type !== "toolCall" || resultIds.has(part.id),
				);
				if (content.length === 0) continue;
				for (const call of calls.filter((candidate) => resultIds.has(candidate.id))) {
					callIds.add(call.id);
				}
				retained.push({ ...message, content } as AgentMessage);
				continue;
			}
			for (const call of calls) callIds.add(call.id);
		}
		retained.push(message);
	}

	return retained.filter(
		(message) => message.role !== "toolResult" || callIds.has(message.toolCallId),
	);
}

export function appendForkMessages(
	sessionManager: SessionManager,
	messages: readonly AgentMessage[],
): void {
	for (const message of messages) {
		// Projected context also contains custom, branch-summary, and compaction-summary
		// messages. appendMessage stores them as message entries; convertToLlm handles them.
		sessionManager.appendMessage(message as AppendableMessage);
	}
}
