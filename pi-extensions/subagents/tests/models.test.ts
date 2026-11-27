import assert from "node:assert/strict";
import test from "node:test";
import type { Model } from "@earendil-works/pi-ai";
import { resolveTaskModel } from "../models.ts";

const cheap = { provider: "opencode", id: "deepseek-flash" } as Model<any>;
const strong = { provider: "anthropic", id: "claude-sonnet" } as Model<any>;

function ctx(overrides: Record<string, unknown> = {}): any {
	return {
		modelRegistry: {
			find: (provider: string, id: string) =>
				[cheap, strong].find((model) => model.provider === provider && model.id === id),
			getAll: () => [cheap, strong],
			hasConfiguredAuth: () => true,
		},
		scopedModels: [],
		...overrides,
	};
}

test("resolves provider/model and bare ids", () => {
	assert.equal(resolveTaskModel(ctx(), "opencode/deepseek-flash", []), cheap);
	assert.equal(resolveTaskModel(ctx(), "claude-sonnet", []), strong);
	assert.equal(resolveTaskModel(ctx(), undefined, []), undefined);
});

test("unknown models and missing credentials fail clearly", () => {
	assert.throws(() => resolveTaskModel(ctx(), "nope/nope", []), /Unknown model/);
	assert.throws(
		() => resolveTaskModel(ctx({ modelRegistry: { ...ctx().modelRegistry, hasConfiguredAuth: () => false } }), "opencode/deepseek-flash", []),
		/no configured credentials. Omit model to inherit the parent model/,
	);
	assert.equal(resolveTaskModel(ctx(), "", []), undefined);
});

test("scoped models constrain explicit overrides", () => {
	const scoped = ctx({ scopedModels: [{ model: cheap }] });
	assert.equal(resolveTaskModel(scoped, "opencode/deepseek-flash", []), cheap);
	assert.throws(() => resolveTaskModel(scoped, "anthropic/claude-sonnet", []), /scoped models/);
});

test("allowedModels patterns constrain explicit overrides", () => {
	assert.equal(resolveTaskModel(ctx(), "opencode/deepseek-flash", ["opencode/*"]), cheap);
	assert.equal(resolveTaskModel(ctx(), "opencode/deepseek-flash", ["*flash*"]), cheap);
	assert.throws(() => resolveTaskModel(ctx(), "anthropic/claude-sonnet", ["opencode/*"]), /allowedModels/);
});
