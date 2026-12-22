import * as fs from "node:fs";
import * as path from "node:path";
import type { ResultStore } from "./results.ts";
import { resultText } from "./results.ts";
import { SpecError } from "./validate.ts";

export const MAX_EVIDENCE_FILE_BYTES = 64 * 1024;
export const MAX_EVIDENCE_TOTAL_BYTES = 192 * 1024;

export interface PreparedFile {
	name: string;
	bytes: number;
	content: string;
	source: string;
}

function escapeXmlAttribute(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll('"', "&quot;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");
}

function checkBudget(file: { label: string; bytes: number }, total: number): number {
	if (file.bytes > MAX_EVIDENCE_FILE_BYTES) {
		throw new SpecError(
			`files: ${file.label} is ${file.bytes} bytes, above the per-file limit of ${MAX_EVIDENCE_FILE_BYTES} bytes.`,
		);
	}
	const next = total + file.bytes;
	if (next > MAX_EVIDENCE_TOTAL_BYTES) {
		throw new SpecError(
			`files: total evidence is ${next} bytes, above the per-task limit of ${MAX_EVIDENCE_TOTAL_BYTES} bytes.`,
		);
	}
	return next;
}

function decodeStrictUtf8(buffer: Buffer, label: string): string {
	if (buffer.includes(0)) {
		throw new SpecError(`files: ${label} looks like binary data, not UTF-8 text.`);
	}
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
	} catch {
		throw new SpecError(`files: ${label} is not strict UTF-8 text (binary or invalid encoding).`);
	}
}

/**
 * Prepare explicit evidence files for one task. Every entry is complete or the
 * task is rejected; nothing is truncated. Canonical paths and result refs are
 * deduped in first-seen order.
 */
export function prepareFiles(
	cwd: string,
	files: readonly string[] | undefined,
	resultStore?: ResultStore,
): PreparedFile[] {
	if (files === undefined) return [];
	if (!Array.isArray(files)) throw new SpecError("files must be an array of paths or result refs.");
	const prepared: PreparedFile[] = [];
	const seen = new Set<string>();
	let totalBytes = 0;

	for (const raw of files) {
		if (typeof raw !== "string" || !raw.trim()) {
			throw new SpecError("files entries must be non-empty strings.");
		}
		const entry = raw.trim();
		if (entry.startsWith("result:")) {
			const dedupeKey = `ref:${entry}`;
			if (seen.has(dedupeKey)) continue;
			seen.add(dedupeKey);
			if (!resultStore) throw new SpecError("files: result refs require a result store.");
			let artifact;
			try {
				artifact = resultStore.readByRef(entry);
			} catch (error) {
				throw new SpecError(
					`files: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			const content = resultText(artifact);
			const bytes = Buffer.byteLength(content, "utf8");
			totalBytes = checkBudget({ label: entry, bytes }, totalBytes);
			prepared.push({ name: entry, bytes, content, source: entry });
			continue;
		}

		const resolved = path.resolve(cwd, entry);
		let canonical: string;
		try {
			canonical = fs.realpathSync(resolved);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT") throw new SpecError(`files: file not found: ${entry}`);
			throw new SpecError(
				`files: cannot access ${entry}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		const dedupeKey = `path:${canonical}`;
		if (seen.has(dedupeKey)) continue;
		seen.add(dedupeKey);

		let stat: fs.Stats;
		try {
			stat = fs.statSync(canonical);
		} catch (error) {
			throw new SpecError(
				`files: cannot stat ${entry}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (stat.isDirectory()) {
			throw new SpecError(`files: ${entry} is a directory, not a file.`);
		}
		if (!stat.isFile()) {
			throw new SpecError(`files: ${entry} is not a regular file.`);
		}
		if (stat.size > MAX_EVIDENCE_FILE_BYTES) {
			throw new SpecError(
				`files: ${entry} is ${stat.size} bytes, above the per-file limit of ${MAX_EVIDENCE_FILE_BYTES} bytes.`,
			);
		}
		if (totalBytes + stat.size > MAX_EVIDENCE_TOTAL_BYTES) {
			throw new SpecError(
				`files: total evidence would be ${totalBytes + stat.size} bytes, above the per-task limit of ${MAX_EVIDENCE_TOTAL_BYTES} bytes.`,
			);
		}
		let buffer: Buffer;
		try {
			buffer = fs.readFileSync(canonical);
		} catch (error) {
			throw new SpecError(
				`files: cannot read ${entry}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		const content = decodeStrictUtf8(buffer, entry);
		totalBytes = checkBudget({ label: entry, bytes: buffer.length }, totalBytes);
		const relative = path.relative(cwd, canonical);
		const name = relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative : canonical;
		prepared.push({ name, bytes: buffer.length, content, source: canonical });
	}

	return prepared;
}

export function renderFilesBlock(files: readonly PreparedFile[]): string {
	if (files.length === 0) return "";
	const blocks = files.map((file) => {
		const content = file.content.endsWith("\n") ? file.content : `${file.content}\n`;
		return `<file name="${escapeXmlAttribute(file.name)}" bytes="${file.bytes}">\n${content}</file>`;
	});
	return `<files>\n${blocks.join("\n")}\n</files>`;
}
