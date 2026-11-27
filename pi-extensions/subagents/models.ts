import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { SpecError } from "./validate.ts";

export function modelRef(model: Model<any>): string {
	return `${model.provider}/${model.id}`;
}

function globMatches(pattern: string, value: string): boolean {
	const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
	return new RegExp(`^${escaped}$`, "i").test(value);
}

function allowedByConfig(model: Model<any>, patterns: readonly string[]): boolean {
	if (patterns.length === 0) return true;
	const provider = model.provider;
	const id = model.id;
	return patterns.some((pattern) => {
		const trimmed = pattern.trim();
		if (!trimmed) return false;
		return globMatches(trimmed, `${provider}/${id}`) || globMatches(trimmed, id);
	});
}

/**
 * Resolve a task's explicit model reference. An explicit model must be in the
 * session's scoped models (when scoping is configured) and in allowedModels
 * (when that allowlist is non-empty). Inheriting the parent model bypasses this.
 */
export function resolveTaskModel(
	ctx: ExtensionToolContext,
	reference: string | undefined,
	allowedModels: readonly string[],
): Model<any> | undefined {
	if (!reference) return undefined;
	const registry = ctx.modelRegistry;
	if (!registry) throw new SpecError("This session cannot resolve model names.");

	const trimmed = reference.trim();
	const slash = trimmed.indexOf("/");
	let model: Model<any> | undefined;
	if (slash > 0) {
		const provider = trimmed.slice(0, slash);
		const id = trimmed.slice(slash + 1);
		model = registry.find(provider, id);
	}
	if (!model) {
		const all = registry.getAll();
		model = all.find((candidate) => candidate.id === trimmed) ?? all.find((candidate) => modelRef(candidate) === trimmed);
	}
	if (!model) throw new SpecError(`Unknown model "${trimmed}". Use a provider/model id available to this session.`);

	if (registry.hasConfiguredAuth && !registry.hasConfiguredAuth(model)) {
		throw new SpecError(
			`Model "${modelRef(model)}" has no configured credentials. Omit model to inherit the parent model.`,
		);
	}

	const scoped = ctx.scopedModels ?? [];
	if (scoped.length > 0 && !scoped.some((entry) => entry.model.provider === model.provider && entry.model.id === model.id)) {
		throw new SpecError(`Model "${modelRef(model)}" is outside this session's scoped models.`);
	}
	if (!allowedByConfig(model, allowedModels)) {
		throw new SpecError(
			`Model "${modelRef(model)}" is not in allowedModels. Add it to subagents.json or omit the override.`,
		);
	}
	return model;
}
