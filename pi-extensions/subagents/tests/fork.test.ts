import assert from "node:assert/strict";
import test from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Usage, UserMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { buildForkMessages, appendForkMessages, estimateMessageTokens, slimForkMessages } from "../fork.ts";

const usage: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: Date.now() };
}

function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		usage,
		stopReason,
		timestamp: Date.now(),
	};
}

function toolCall(id: string): AssistantMessage {
	return assistant([{ type: "toolCall", id, name: "read", arguments: { path: "a.ts" } }], "toolUse");
}

function toolResult(id: string): AgentMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "read",
		content: [{ type: "text", text: "result" }],
		isError: false,
		timestamp: Date.now(),
	};
}

test("fork drops system messages that declare the parent's prompt and tools", () => {
	const messages = [user("question"), assistant([{ type: "text", text: "answer" }])] as AgentMessage[];
	const withSystem = [
		{ role: "system", content: "parent prompt", timestamp: Date.now() },
		...messages,
	] as AgentMessage[];
	assert.deepEqual(buildForkMessages(withSystem), messages);
});

test("fork drops an in-flight assistant tool call and its orphaned results", () => {
	const messages = [
		user("question"),
		toolCall("call-1"),
		toolResult("call-1"),
		toolCall("call-2"),
	] as AgentMessage[];
	const fork = buildForkMessages(messages);
	assert.equal(fork.length, 3);
	assert.equal(fork[0]?.role, "user");
	assert.equal(fork[1]?.role, "assistant");
	assert.equal(fork[2]?.role, "toolResult");
	const retained = fork[1] as AssistantMessage;
	assert.equal(retained.content[0]?.type, "toolCall");
	assert.equal((retained.content[0] as { id: string }).id, "call-1");
});

test("fork keeps paired tool calls and results", () => {
	const messages = [user("question"), toolCall("call-1"), toolResult("call-1"), assistant([{ type: "text", text: "done" }])] as AgentMessage[];
	assert.deepEqual(buildForkMessages(messages), messages);
});

test("fork drops orphan tool results with no assistant call", () => {
	const messages = [user("question"), toolResult("ghost")] as AgentMessage[];
	assert.deepEqual(buildForkMessages(messages), [messages[0]]);
});

test("fork preserves a compacted parent's projected summary", () => {
	const session = SessionManager.inMemory("/tmp/project");
	session.appendMessage(user("ancient history"));
	session.appendMessage(assistant([{ type: "text", text: "ancient answer" }]));
	const first = session.appendMessage(user("before compaction"));
	session.appendMessage(assistant([{ type: "text", text: "old answer" }]));
	session.appendCompaction("summary of earlier work", first, 500);
	session.appendMessage(user("after compaction"));
	session.appendMessage(assistant([{ type: "text", text: "new answer" }]));

	const projected = session.buildSessionProjection().messages;
	const fork = buildForkMessages(projected);
	assert.equal(fork[0]?.role, "compactionSummary");
	assert.ok(fork.some((message) => message.role === "user" && message.content === "after compaction"));
	assert.ok(fork.some((message) => message.role === "assistant"));
	assert.ok(!fork.some((message) => message.role === "user" && message.content === "ancient history"));
});

test("fork preserves context edits applied by the parent", () => {
	const session = SessionManager.inMemory("/tmp/project");
	const id = session.appendMessage(user("secret token"));
	session.appendContextEdit(id, { content: "[redacted by parent]" });
	session.appendMessage(assistant([{ type: "text", text: "ok" }]));

	const fork = buildForkMessages(session.buildSessionProjection().messages);
	const edited = fork.find((message) => message.role === "user");
	assert.equal(edited?.role, "user");
	assert.equal((edited as UserMessage).content, "[redacted by parent]");
});

test("fork preserves custom messages from parent extensions", () => {
	const session = SessionManager.inMemory("/tmp/project");
	session.appendMessage(user("question"));
	session.appendCustomMessageEntry("test-extension", "important note", true);
	session.appendMessage(assistant([{ type: "text", text: "ok" }]));

	const fork = buildForkMessages(session.buildSessionProjection().messages);
	const custom = fork.find((message) => message.role === "custom");
	assert.equal(custom?.role, "custom");
	assert.equal((custom as { content: string }).content, "important note");
});

test("appendForkMessages copies projected messages into a child session", () => {
	const fork = buildForkMessages([user("question"), assistant([{ type: "text", text: "answer" }])] as AgentMessage[]);
	const child = SessionManager.inMemory("/tmp/project");
	appendForkMessages(child, fork);
	assert.deepEqual(child.buildSessionProjection().messages, fork);
});

test("fork drops only the in-flight tool call and keeps the assistant's text", () => {
	const inFlight = assistant([
		{ type: "text", text: "I will inspect one more file." },
		{ type: "toolCall", id: "call-2", name: "read", arguments: { path: "b.ts" } },
	], "toolUse");
	const messages = [user("question"), inFlight] as AgentMessage[];
	const fork = buildForkMessages(messages);
	assert.equal(fork.length, 2);
	const retained = fork[1] as AssistantMessage;
	assert.deepEqual(retained.content, [{ type: "text", text: "I will inspect one more file." }]);
});

test("estimateMessageTokens counts messages, not discarded parent system prompts", () => {
	const kept = [user("hi"), assistant([{ type: "text", text: "hello" }])] as AgentMessage[];
	assert.ok(estimateMessageTokens(kept) < estimateMessageTokens([{ role: "system", content: "x".repeat(10_000), timestamp: 1 }, ...kept] as AgentMessage[]));
});

test("slimForkMessages replaces old tool results while preserving recent ones and pairing", () => {
	const messages = [
		user("start"),
		toolCall("c1"),
		{ ...toolResult("c1"), content: [{ type: "text", text: "old ".repeat(2000) }] },
		toolCall("c2"),
		{ ...toolResult("c2"), content: [{ type: "text", text: "old ".repeat(2000) }] },
		toolCall("c3"),
		toolResult("c3"),
		toolCall("c4"),
		toolResult("c4"),
		assistant([{ type: "text", text: "final answer" }]),
	] as AgentMessage[];
	const before = estimateMessageTokens(messages);
	const slimmed = slimForkMessages(messages, 200);
	assert.equal(slimmed.slimmed, 2);
	assert.equal(slimmed.changed, true);
	assert.ok(estimateMessageTokens(slimmed.messages) < before);
	assert.equal(slimmed.messages.length, messages.length);
	// Recent results are intact, old ones carry a bounded placeholder.
	assert.deepEqual((slimmed.messages[6] as any).content, (messages[6] as any).content);
	assert.deepEqual((slimmed.messages[8] as any).content, (messages[8] as any).content);
	assert.match((slimmed.messages[2] as any).content[0].text, /omitted/);
	const callIds = new Set(
		slimmed.messages
			.filter((message) => message.role === "assistant")
			.flatMap((message: any) => message.content.filter((part: any) => part.type === "toolCall").map((part: any) => part.id)),
	);
	for (const message of slimmed.messages) {
		if (message.role === "toolResult") assert.ok(callIds.has(message.toolCallId));
	}
	const last = slimmed.messages[slimmed.messages.length - 1] as any;
	assert.equal(last.content[0].text, "final answer");
});

test("slimForkMessages can slim an older result while keeping the only recent result", () => {
	const messages = [
		user("start"),
		toolCall("c1"),
		{ ...toolResult("c1"), content: [{ type: "text", text: "old ".repeat(2000) }] },
		toolCall("c2"),
		toolResult("c2"),
	] as AgentMessage[];
	const slimmed = slimForkMessages(messages, 100);
	assert.equal(slimmed.slimmed, 1);
	assert.match((slimmed.messages[2] as any).content[0].text, /omitted/);
	assert.deepEqual((slimmed.messages[4] as any).content, (messages[4] as any).content);
});
