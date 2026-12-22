import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { RunStatus, UsageStats } from "./types.ts";

export class ResultStoreError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ResultStoreError";
	}
}

export interface ResultArtifact {
	ref: string;
	runId: string;
	name: string;
	agent?: string;
	template?: string;
	status: RunStatus;
	task: string;
	context: string;
	output: string;
	error?: string;
	files: string[];
	usage: UsageStats;
	model?: string;
	createdAt: number;
	startedAt?: number;
	endedAt: number;
	cwd: string;
	parentRunId?: string;
	parentName?: string;
	depth: number;
	access?: string;
	tools?: string[];
	warnings?: string[];
	retired?: boolean;
}

export interface ResultRecordInput extends Omit<ResultArtifact, "ref"> {}

interface ResultIndexEntry {
	ref: string;
	runId: string;
	name: string;
	endedAt: number;
}

interface ResultIndex {
	version: 1;
	counters: Record<string, number>;
	entries: ResultIndexEntry[];
}

export function defaultResultStoreDir(): string {
	return path.join(getAgentDir(), "subagents", "results");
}

export function sanitizeResultName(value: string | undefined, fallback = "agent"): string {
	const cleaned = (value ?? "").trim().replace(/\s+/g, "-").replace(/[^\w.-]+/g, "_");
	return (cleaned || fallback).slice(0, 60);
}

export function resultText(artifact: Pick<ResultArtifact, "output" | "error">): string {
	if (artifact.output) return artifact.output;
	if (artifact.error) return `Error: ${artifact.error}`;
	return "(no output)";
}

function emptyIndex(): ResultIndex {
	return { version: 1, counters: {}, entries: [] };
}

function writeJsonAtomic(filePath: string, value: unknown): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
	try {
		fs.writeFileSync(tmp, JSON.stringify(value, null, 2), "utf8");
		fs.renameSync(tmp, filePath);
	} catch (error) {
		try {
			fs.unlinkSync(tmp);
		} catch {
			// ignore cleanup failure
		}
		throw error;
	}
}

export class ResultStore {
	readonly rootDir: string;

	constructor(rootDir: string = defaultResultStoreDir()) {
		this.rootDir = rootDir;
	}

	private get indexPath(): string {
		return path.join(this.rootDir, "index.json");
	}

	private get payloadDir(): string {
		return path.join(this.rootDir, "payloads");
	}

	private payloadPath(ref: string): string {
		return path.join(this.payloadDir, `${encodeURIComponent(ref)}.json`);
	}

	private readIndex(): ResultIndex {
		let raw: string;
		try {
			raw = fs.readFileSync(this.indexPath, "utf8");
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT") return emptyIndex();
			throw new ResultStoreError(
				`Could not read result index: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		try {
			const parsed = JSON.parse(raw) as Partial<ResultIndex>;
			const counters: Record<string, number> = {};
			if (parsed.counters && typeof parsed.counters === "object") {
				for (const [key, value] of Object.entries(parsed.counters)) {
					if (typeof value === "number" && Number.isFinite(value)) counters[key] = Math.max(0, Math.floor(value));
				}
			}
			const entries = Array.isArray(parsed.entries)
				? parsed.entries.filter(
						(entry): entry is ResultIndexEntry =>
							Boolean(entry) &&
							typeof entry === "object" &&
							typeof (entry as ResultIndexEntry).ref === "string" &&
							typeof (entry as ResultIndexEntry).runId === "string",
					)
				: [];
			return { version: 1, counters, entries };
		} catch (error) {
			throw new ResultStoreError(
				`Could not parse result index: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	private readArtifact(entry: ResultIndexEntry): ResultArtifact {
		const payload = this.payloadPath(entry.ref);
		let raw: string;
		try {
			raw = fs.readFileSync(payload, "utf8");
		} catch {
			throw new ResultStoreError(`Result ${entry.ref} was not found (unknown or pruned).`);
		}
		try {
			const artifact = JSON.parse(raw) as ResultArtifact;
			if (!artifact || typeof artifact !== "object" || typeof artifact.output !== "string") {
				throw new Error("invalid payload");
			}
			return artifact;
		} catch {
			throw new ResultStoreError(`Result ${entry.ref} payload is unreadable.`);
		}
	}

	private pruneEntries(index: ResultIndex, retainedResults: number): void {
		const cap = Math.max(1, Math.min(1_000, Math.floor(retainedResults || 100)));
		while (index.entries.length > cap) {
			const removed = index.entries.shift()!;
			try {
				fs.unlinkSync(this.payloadPath(removed.ref));
			} catch {
				// Payload may already be gone; the entry and counter are what matter.
			}
		}
	}

	record(input: ResultRecordInput, retainedResults = 100): ResultArtifact {
		const index = this.readIndex();
		const key = sanitizeResultName(input.name);
		const counter = (index.counters[key] ?? 0) + 1;
		index.counters[key] = counter;
		const ref = `result:${key}#${counter}`;
		const artifact: ResultArtifact = { ...input, ref };
		writeJsonAtomic(this.payloadPath(ref), artifact);
		index.entries.push({
			ref,
			runId: input.runId,
			name: input.name,
			endedAt: input.endedAt,
		});
		this.pruneEntries(index, retainedResults);
		writeJsonAtomic(this.indexPath, index);
		return artifact;
	}

	prune(retainedResults: number): void {
		const index = this.readIndex();
		this.pruneEntries(index, retainedResults);
		writeJsonAtomic(this.indexPath, index);
	}

	readByRef(ref: string): ResultArtifact {
		const trimmed = ref.trim();
		const index = this.readIndex();
		const entry = [...index.entries].reverse().find((candidate) => candidate.ref === trimmed);
		if (!entry) {
			throw new ResultStoreError(`Result ${trimmed || "(empty ref)"} was not found (unknown or pruned).`);
		}
		return this.readArtifact(entry);
	}

	readByRunId(runId: string): ResultArtifact {
		const trimmed = runId.trim();
		const index = this.readIndex();
		const entry = [...index.entries].reverse().find((candidate) => candidate.runId === trimmed);
		if (!entry) {
			throw new ResultStoreError(`No stored result for run ${trimmed || "(empty id)"} (unknown or pruned).`);
		}
		return this.readArtifact(entry);
	}
}
