import assert from "node:assert/strict";
import test from "node:test";
import { loadBundledModule } from "../../helpers/load-bundled-module.mjs";

async function loadModel() {
	return loadBundledModule({
		entry: "webview/composer/model.ts",
		name: "composer-model",
	});
}

test("attachReferenceSpans locates markers left to right and drops missing ones", async () => {
	const loaded = await loadModel();
	try {
		const text = "Review @src/a.ts and @src/b.ts then @src/a.ts again";
		const references = [
			{
				kind: "file",
				id: "a",
				revision: 0,
				marker: "@src/a.ts",
				displayPath: "src/a.ts",
			},
			{
				kind: "file",
				id: "b",
				revision: 0,
				marker: "@src/b.ts",
				displayPath: "src/b.ts",
			},
			{
				kind: "file",
				id: "missing",
				revision: 0,
				marker: "@src/gone.ts",
				displayPath: "src/gone.ts",
			},
		];
		const firstStart = text.indexOf("@src/a.ts");
		const secondStart = text.indexOf("@src/b.ts");
		assert.deepEqual(loaded.module.attachReferenceSpans(text, references), [
			{
				...references[0],
				start: firstStart,
				end: firstStart + "@src/a.ts".length,
			},
			{
				...references[1],
				start: secondStart,
				end: secondStart + "@src/b.ts".length,
			},
		]);
		assert.deepEqual(loaded.module.attachReferenceSpans("no markers here", references), []);
	} finally {
		await loaded.dispose();
	}
});

test("attachReferenceSpans matches repeated markers in order", async () => {
	const loaded = await loadModel();
	try {
		const text = "@src/a.ts then @src/a.ts";
		const reference = {
			kind: "file",
			id: "a",
			revision: 0,
			marker: "@src/a.ts",
			displayPath: "src/a.ts",
		};
		const references = [reference, { ...reference, id: "a2" }];
		assert.deepEqual(
			loaded.module
				.attachReferenceSpans(text, references)
				.map((span) => span.start),
			[0, text.indexOf("@src/a.ts", 1)],
		);
	} finally {
		await loaded.dispose();
	}
});
