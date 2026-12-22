import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
	MAX_EVIDENCE_FILE_BYTES,
	MAX_EVIDENCE_TOTAL_BYTES,
	prepareFiles,
	renderFilesBlock,
} from "../evidence.ts";
import { ResultStore } from "../results.ts";
import { SpecError } from "../validate.ts";

function tempDir(): { dir: string; cleanup: () => void } {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-evidence-"));
	return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test("relative and absolute paths are framed with names and exact bytes", () => {
	const { dir, cleanup } = tempDir();
	fs.writeFileSync(path.join(dir, "plan.md"), "hello\n");
	const absolute = path.join(dir, "abs.txt");
	fs.writeFileSync(absolute, "world");
	const files = prepareFiles(dir, ["plan.md", absolute]);
	assert.equal(files.length, 2);
	assert.equal(files[0]?.name, "plan.md");
	assert.equal(files[0]?.bytes, 6);
	assert.equal(files[1]?.name, "abs.txt");
	const block = renderFilesBlock(files);
	assert.match(block, /^<files>\n<file name="plan\.md" bytes="6">\nhello\n<\/file>/);
	assert.match(block, /<file name="abs\.txt" bytes="5">\nworld\n<\/file>\n<\/files>$/);
	cleanup();
});

test("canonical paths and result refs are deduped", () => {
	const { dir, cleanup } = tempDir();
	fs.mkdirSync(path.join(dir, "sub"));
	fs.writeFileSync(path.join(dir, "a.txt"), "same");
	const store = new ResultStore(path.join(dir, "results"));
	const artifact = store.record({
		runId: "r1",
		name: "scout",
		status: "completed",
		task: "t",
		context: "c",
		output: "result text",
		files: [],
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		createdAt: 1,
		endedAt: 2,
		cwd: dir,
		depth: 1,
	});
	const files = prepareFiles(dir, ["a.txt", "./a.txt", path.join(dir, "sub", "..", "a.txt"), artifact.ref, artifact.ref], store);
	assert.equal(files.filter((file) => file.name === "a.txt").length, 1);
	assert.equal(files.filter((file) => file.source === artifact.ref).length, 1);
	assert.equal(files.find((file) => file.source === artifact.ref)?.content, "result text");
	cleanup();
});

test("missing, directory, binary, invalid UTF-8, and oversized files are rejected", () => {
	const { dir, cleanup } = tempDir();
	assert.throws(() => prepareFiles(dir, ["missing.txt"]), SpecError);
	fs.mkdirSync(path.join(dir, "dir"));
	assert.throws(() => prepareFiles(dir, ["dir"]), /directory/);
	fs.writeFileSync(path.join(dir, "binary.bin"), Buffer.from([0, 1, 2, 3]));
	assert.throws(() => prepareFiles(dir, ["binary.bin"]), /binary/);
	fs.writeFileSync(path.join(dir, "bad-utf8.txt"), Buffer.from([0xff, 0xfe, 0xfd]));
	assert.throws(() => prepareFiles(dir, ["bad-utf8.txt"]), /UTF-8/);
	fs.writeFileSync(path.join(dir, "big.txt"), Buffer.alloc(MAX_EVIDENCE_FILE_BYTES + 1, "x"));
	assert.throws(() => prepareFiles(dir, ["big.txt"]), /per-file limit/);
	assert.throws(() => prepareFiles(dir, [""]), /non-empty/);
	fs.writeFileSync(path.join(dir, "ok.txt"), "ok");
	assert.throws(() => prepareFiles(dir, ["ok.txt", ""]), /non-empty/);
	cleanup();
});

test("total evidence budget is enforced without truncation", () => {
	const { dir, cleanup } = tempDir();
	const chunk = "x".repeat(60_000);
	fs.writeFileSync(path.join(dir, "a.txt"), chunk);
	fs.writeFileSync(path.join(dir, "b.txt"), chunk);
	fs.writeFileSync(path.join(dir, "c.txt"), chunk);
	fs.writeFileSync(path.join(dir, "d.txt"), "x".repeat(20_000));
	assert.ok(4 * 20_000 > 0 && MAX_EVIDENCE_TOTAL_BYTES === 192 * 1024);
	assert.throws(() => prepareFiles(dir, ["a.txt", "b.txt", "c.txt", "d.txt"]), /per-task limit/);
	cleanup();
});

test("result refs resolve through a fresh store instance", () => {
	const { dir, cleanup } = tempDir();
	const storeDir = path.join(dir, "results");
	const store = new ResultStore(storeDir);
	const artifact = store.record({
		runId: "r1",
		name: "worker",
		status: "completed",
		task: "t",
		context: "c",
		output: "durable report",
		files: [],
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		createdAt: 1,
		endedAt: 2,
		cwd: dir,
		depth: 1,
	});
	const reopened = new ResultStore(storeDir);
	const files = prepareFiles(dir, [artifact.ref], reopened);
	assert.equal(files.length, 1);
	assert.equal(files[0]?.content, "durable report");
	cleanup();
});

test("file attribute names are XML-escaped", () => {
	const { dir, cleanup } = tempDir();
	fs.writeFileSync(path.join(dir, 'a&"b.txt'), "x");
	const files = prepareFiles(dir, ['a&"b.txt']);
	const block = renderFilesBlock(files);
	assert.match(block, /name="a&amp;&quot;b\.txt"/);
	cleanup();
});
