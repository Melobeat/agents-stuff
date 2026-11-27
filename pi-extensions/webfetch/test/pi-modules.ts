/**
 * Resolve pi's host-provided packages for local tests.
 *
 * Pi maps these imports to its own installation when it loads an extension. Plain
 * `node --test` does not, so resolve them from the active pi release instead.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

const installRoot = path.join(os.homedir(), ".pi", "agent", "install");
const version = fs.readFileSync(path.join(installRoot, "current-version"), "utf8").trim();
const modules = path.join(installRoot, "releases", version, "node_modules");

const HOST_PACKAGES = [
	"@earendil-works/pi-agent-core",
	"@earendil-works/pi-ai",
	"@earendil-works/pi-coding-agent",
	"@earendil-works/pi-tui",
	"typebox",
];

interface PackageJson {
	exports?: string | Record<string, unknown>;
	main?: string;
	module?: string;
}

function splitSpecifier(specifier: string): { name: string; subpath: string } {
	const parts = specifier.split("/");
	if (specifier.startsWith("@")) {
		return { name: parts.slice(0, 2).join("/"), subpath: parts.slice(2).join("/") };
	}
	return { name: parts[0]!, subpath: parts.slice(1).join("/") };
}

function entryTarget(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	if (!value || typeof value !== "object") return undefined;
	const record = value as Record<string, unknown>;
	return (
		(typeof record.import === "string" ? record.import : undefined) ??
		(typeof record.default === "string" ? record.default : undefined)
	);
}

function resolveHost(specifier: string): string | undefined {
	const { name, subpath } = splitSpecifier(specifier);
	if (!HOST_PACKAGES.includes(name)) return undefined;
	const dir = path.join(modules, name);
	const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as PackageJson;
	const exportsMap =
		pkg.exports && typeof pkg.exports === "object" && !Array.isArray(pkg.exports)
			? (pkg.exports as Record<string, unknown>)
			: undefined;
	let target: string | undefined;
	if (exportsMap) {
		const key = subpath ? `./${subpath}` : ".";
		const exact = entryTarget(exportsMap[key]);
		if (exact) target = exact;
		if (!target) {
			const key = subpath ? `./${subpath}` : ".";
			for (const [pattern, value] of Object.entries(exportsMap)) {
				if (!pattern.includes("*")) continue;
				const [prefix, suffix] = pattern.split("*");
				if (!prefix || !key.startsWith(prefix)) continue;
				if (suffix && !key.endsWith(suffix)) continue;
				const middle = key.slice(prefix.length, suffix ? -suffix.length : undefined);
				const resolved = entryTarget(value);
				if (resolved) {
					target = resolved.replaceAll("*", middle);
					break;
				}
			}
		}
	}
	if (!target) target = pkg.module ?? pkg.main;
	return target ? pathToFileURL(path.join(dir, target)).href : undefined;
}

registerHooks({
	resolve(specifier, context, nextResolve) {
		const url = resolveHost(specifier);
		return url ? { url, shortCircuit: true } : nextResolve(specifier, context);
	},
});
