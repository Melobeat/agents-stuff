import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionManager } from "@earendil-works/pi-coding-agent";

type AppendableMessage = Parameters<SessionManager["appendMessage"]>[0];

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
