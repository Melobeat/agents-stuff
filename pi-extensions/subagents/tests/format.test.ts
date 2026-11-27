import assert from "node:assert/strict";
import test from "node:test";
import {
	formatDuration,
	formatTokens,
	formatToolCall,
	getDisplayItems,
	getFinalOutput,
	truncateChars,
} from "../format.ts";

test("formatTokens keeps small numbers and abbreviates large ones", () => {
	assert.equal(formatTokens(0), "0");
	assert.equal(formatTokens(999), "999");
	assert.equal(formatTokens(1500), "1.5k");
	assert.equal(formatTokens(15_000), "15k");
	assert.equal(formatTokens(1_500_000), "1.5M");
});

test("formatDuration uses seconds, minutes, and hours", () => {
	assert.equal(formatDuration(0), "0s");
	assert.equal(formatDuration(12_000), "12s");
	assert.equal(formatDuration(65_000), "1m 5s");
	assert.equal(formatDuration(3_600_000), "1h");
});

test("truncateChars reports the omitted amount", () => {
	const result = truncateChars("abcdef", 3, "Test");
	assert.match(result, /^abc/);
	assert.match(result, /Test truncated: 3 characters omitted/);
});

test("truncateChars does not split surrogate pairs", () => {
	const result = truncateChars("a😀b", 2, "Test");
	assert.equal(result, "a\n\n[Test truncated: 3 characters omitted]");
});

test("getFinalOutput returns the last assistant text", () => {
	const messages = [
		{ role: "user", content: [{ type: "text", text: "task" }] },
		{ role: "assistant", content: [{ type: "text", text: "first" }] },
		{ role: "toolResult", content: [{ type: "text", text: "noise" }] },
		{ role: "assistant", content: [{ type: "text", text: "final" }] },
	];
	assert.equal(getFinalOutput(messages), "final");
});

test("getDisplayItems extracts text and tool calls", () => {
	const items = getDisplayItems([
		{
			role: "assistant",
			content: [
				{ type: "text", text: "Checking." },
				{ type: "toolCall", name: "read", arguments: { path: "src/a.ts" } },
			],
		},
	]);
	assert.deepEqual(items, [
		{ type: "text", text: "Checking." },
		{ type: "toolCall", name: "read", args: { path: "src/a.ts" } },
	]);
});

test("formatToolCall renders common tools", () => {
	assert.match(formatToolCall("bash", { command: "npm test" }), /\$ npm test/);
	assert.match(formatToolCall("read", { path: "/home/u/a.ts" }), /read/);
	assert.match(formatToolCall("read", { file_path: "a.ts", offset: 10, limit: 5 }), /^read a\.ts:10-14$/);
	assert.match(formatToolCall("edit", { file_path: "a.ts" }), /^edit a\.ts$/);
});
