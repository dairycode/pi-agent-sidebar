import assert from "node:assert/strict";
import test from "node:test";
import { loadBundledModule } from "../../helpers/load-bundled-module.mjs";

async function loadStore() {
	return loadBundledModule({
		entry: "src/provider/composerReferenceStore.ts",
		name: "composer-reference-store",
		plugins: [
			{
				name: "mock-vscode",
				setup(buildApi) {
					buildApi.onResolve({ filter: /^vscode$/ }, () => ({
						path: "vscode",
						namespace: "mock-vscode",
					}));
					buildApi.onLoad({ filter: /.*/, namespace: "mock-vscode" }, () => ({
						loader: "js",
						contents: `
							const state = () => globalThis.__composerReferenceVscodeMock;
							export const DiagnosticSeverity = {
								Error: 0,
								Warning: 1,
								Information: 2,
								Hint: 3,
							};
							export const SymbolKind = new Proxy({}, {
								get: (_target, key) => state().symbolKinds?.[key],
							});
							export class Selection {
								constructor(start, end) { this.start = start; this.end = end; }
							}
							export class Uri {
								constructor(value) { this.value = value; }
								static parse(value) { return new Uri(value); }
								get scheme() { return "file"; }
								get fsPath() { return this.value; }
								toString() { return this.value; }
							}
							export const TextEditorRevealType = { InCenterIfOutsideViewport: 0 };
							export const languages = {
								getDiagnostics: (uri) => state().diagnostics.get(uri.toString()) ?? [],
							};
							export const workspace = {
								get workspaceFolders() { return state().workspaceFolders; },
								getWorkspaceFolder: (uri) => state().getWorkspaceFolder(uri),
								asRelativePath: (uri, includeFolder) => state().asRelativePath(uri, includeFolder),
								openTextDocument: (uri) => state().openTextDocument(uri),
							};
							export const window = {
								showTextDocument: (document, options) => state().showTextDocument(document, options),
								showWarningMessage: (message) => state().warnings.push(message),
							};
							export const commands = {
								executeCommand: (...args) => state().executeCommand(...args),
							};
						`,
					}));
				},
			},
		],
	});
}

function uri(value, scheme = "file") {
	return {
		scheme,
		fsPath: scheme === "file" ? value : "",
		toString: () =>
			scheme === "file" ? `file://${value}` : `${scheme}:${value}`,
	};
}

function position(line, character) {
	return { line, character };
}

function selection(startLine, startCharacter, endLine, endCharacter) {
	const start = position(startLine, startCharacter);
	const end = position(endLine, endCharacter);
	return {
		start,
		end,
		isEmpty: startLine === endLine && startCharacter === endCharacter,
		intersection: () => ({}),
	};
}

function documentFor(fileUri, text, languageId = "typescript") {
	return {
		uri: fileUri,
		fileName: fileUri.fsPath,
		languageId,
		getText: (range) => {
			if (!range) return text;
			return text.slice(range.start.character, range.end.character);
		},
		offsetAt: (value) => value.character,
		positionAt: (offset) => position(0, offset),
		validatePosition: (value) => value,
	};
}

function editorFor(document, selected) {
	return { document, selection: selected };
}

function installVscodeState() {
	const executedCommands = [];
	const state = {
		workspaceFolders: [{ name: "workspace", uri: uri("/workspace") }],
		diagnostics: new Map(),
		warnings: [],
		symbolKinds: { 5: "Method" },
		getWorkspaceFolder: (value) =>
			value.fsPath.startsWith("/workspace/")
				? state.workspaceFolders[0]
				: undefined,
		asRelativePath: (value, includeFolder) =>
			`${includeFolder ? "workspace/" : ""}${value.fsPath.replace("/workspace/", "")}`,
		openTextDocument: async () => {
			throw new Error("not configured");
		},
		showTextDocument: async () => {
			throw new Error("not configured");
		},
		executeCommand: async (...args) => {
			executedCommands.push(args);
			return undefined;
		},
	};
	globalThis.__composerReferenceVscodeMock = state;
	return { state, executedCommands };
}

function output() {
	const lines = [];
	return { lines, appendLine: (line) => lines.push(line) };
}

test("selection recapture preserves identity, marker order, and increments revision", async () => {
	const loaded = await loadStore();
	try {
		installVscodeState();
		const store = new loaded.module.ComposerReferenceStore(output());
		const document = documentFor(
			uri("/workspace/src/example.ts"),
			"const answer = 42;",
		);
		const selected = selection(0, 6, 0, 12);
		const editor = editorFor(document, selected);

		const id = store.captureSelection(editor);
		const first = store.summaries()[0];
		assert.equal(first.id, id);
		assert.equal(first.revision, 0);
		assert.equal(first.marker, "@src/example.ts#1");

		assert.equal(store.captureSelection(editor), id);
		const second = store.summaries()[0];
		assert.equal(second.id, id);
		assert.equal(second.revision, 1);
		assert.equal(second.marker, first.marker);
		assert.equal(store.summaries().length, 1);
	} finally {
		delete globalThis.__composerReferenceVscodeMock;
		await loaded.dispose();
	}
});

test("resolve validates marker identity and returns prompt-compatible captures", async () => {
	const loaded = await loadStore();
	try {
		installVscodeState();
		const store = new loaded.module.ComposerReferenceStore(output());
		const fileId = store.captureFile(uri("/workspace/src/file.ts"));
		const summary = store.summaries()[0];
		const text = `Review ${summary.marker} now`;
		const start = text.indexOf(summary.marker);
		const resolved = store.resolve(
			[{ id: fileId, revision: 0, start, end: start + summary.marker.length }],
			text,
		);
		assert.equal(resolved.length, 1);
		assert.equal(resolved[0].reference.summary, summary);
		assert.equal(resolved[0].reference.payload.path, "/workspace/src/file.ts");

		assert.throws(
			() =>
				store.resolve(
					[
						{
							id: fileId,
							revision: 1,
							start,
							end: start + summary.marker.length,
						},
					],
					text,
				),
			/A composer reference changed/u,
		);
		assert.throws(
			() =>
				store.resolve(
					[{ id: fileId, revision: 0, start: 0, end: summary.marker.length }],
					text,
				),
			/A composer reference marker changed/u,
		);
		assert.throws(
			() =>
				store.resolve(
					[
						{
							id: fileId,
							revision: 0,
							start,
							end: start + summary.marker.length,
						},
						{
							id: fileId,
							revision: 0,
							start,
							end: start + summary.marker.length,
						},
					],
					text,
				),
			/Duplicate composer reference/u,
		);
	} finally {
		delete globalThis.__composerReferenceVscodeMock;
		await loaded.dispose();
	}
});

test("identity-safe consume does not remove a newer revision", async () => {
	const loaded = await loadStore();
	try {
		installVscodeState();
		const store = new loaded.module.ComposerReferenceStore(output());
		const document = documentFor(uri("/workspace/src/example.ts"), "abcdef");
		const editor = editorFor(document, selection(0, 1, 0, 4));
		store.captureSelection(editor);
		const pendingSnapshot = store.snapshot();
		store.captureSelection(editor);
		assert.equal(store.summaries()[0].revision, 1);

		store.consume(pendingSnapshot);
		assert.equal(store.summaries().length, 1);
		assert.equal(store.summaries()[0].revision, 1);
		store.consume(store.snapshot());
		assert.deepEqual(store.summaries(), []);
	} finally {
		delete globalThis.__composerReferenceVscodeMock;
		await loaded.dispose();
	}
});

test("directory references keep only path metadata and reveal in Explorer", async () => {
	const loaded = await loadStore();
	try {
		const { state, executedCommands } = installVscodeState();
		let opened = false;
		state.openTextDocument = async () => {
			opened = true;
			throw new Error("directories must not open as text");
		};
		const store = new loaded.module.ComposerReferenceStore(output());
		const directoryUri = uri("/workspace/src");
		store.registerResources([{ uri: directoryUri, kind: "directory" }]);

		const summary = store.summaries()[0];
		assert.equal(summary.kind, "directory");
		assert.equal(summary.marker, "@src/");
		const text = `Inspect ${summary.marker}`;
		const start = text.indexOf(summary.marker);
		const [submitted] = store.resolve(
			[
				{
					id: summary.id,
					revision: 0,
					start,
					end: start + summary.marker.length,
				},
			],
			text,
		);
		assert.deepEqual(submitted.reference.payload, {
			path: "/workspace/src",
			uri: "file:///workspace/src",
			displayPath: "src",
			marker: "@src/",
		});

		await store.open(summary.id);
		assert.equal(opened, false);
		assert.deepEqual(executedCommands, [["revealInExplorer", directoryUri]]);
	} finally {
		delete globalThis.__composerReferenceVscodeMock;
		await loaded.dispose();
	}
});

test("registerResources enforces the shared count limit and remove is revision-safe", async () => {
	const loaded = await loadStore();
	try {
		installVscodeState();
		const store = new loaded.module.ComposerReferenceStore(output());
		store.registerResources(
			Array.from({ length: 10 }, (_, index) => ({
				uri: uri(`/workspace/src/file-${index}.ts`),
				kind: "file",
			})),
		);
		assert.equal(store.summaries().length, 10);
		assert.throws(
			() =>
				store.registerResources([
					{ uri: uri("/workspace/src/overflow.ts"), kind: "file" },
				]),
			/Add at most 10 references/u,
		);
		const first = store.summaries()[0];
		assert.equal(store.remove(first.id, first.revision + 1), false);
		assert.equal(store.remove(first.id, first.revision), true);
		assert.equal(store.summaries().length, 9);
	} finally {
		delete globalThis.__composerReferenceVscodeMock;
		await loaded.dispose();
	}
});

test("restoreFromContextBlock clears pending captures and rebuilds submittable references", async () => {
	const loaded = await loadStore();
	try {
		installVscodeState();
		const store = new loaded.module.ComposerReferenceStore(output());
		store.captureFile(uri("/workspace/src/draft.ts"));
		const contextBlock = [
			`- file: ${JSON.stringify({
				path: "/workspace/src/example.ts",
				uri: "file:///workspace/src/example.ts",
				displayPath: "src/example.ts",
				marker: "@src/example.ts",
			})}`,
			`- file: ${JSON.stringify("/workspace/elsewhere/legacy.pdf")}`,
			`- selection: ${JSON.stringify({
				path: "/workspace/src/example.ts",
				uri: "file:///workspace/src/example.ts",
				displayPath: "src/example.ts",
				marker: "@src/example.ts#1",
				languageId: "typescript",
				startLine: 1,
				endLine: 1,
				text: "const answer = 42;",
			})}`,
			`- diagnostics: ${JSON.stringify({ path: "src/example.ts", items: [] })}`,
		].join("\n");

		const { references, attachmentPaths } =
			store.restoreFromContextBlock(contextBlock);
		assert.deepEqual(
			references.map((summary) => `${summary.kind}:${summary.marker}`),
			["file:@src/example.ts", "selection:@src/example.ts#1"],
		);
		// Plain path lines are attachments, not references: they go back to the
		// attachment store, and non-reference context lines are dropped.
		assert.deepEqual(attachmentPaths, ["/workspace/elsewhere/legacy.pdf"]);
		assert.equal(
			store.summaries().some((summary) => summary.marker === "@src/draft.ts"),
			false,
		);
		const selectionSummary = references[1];
		assert.deepEqual(
			{ startLine: selectionSummary.startLine, endLine: selectionSummary.endLine },
			{ startLine: 1, endLine: 1 },
		);

		// Restored references must survive the submit-time resolve checks.
		const text = `See @src/example.ts and @src/example.ts#1 now`;
		const identities = references.map((summary) => ({
			id: summary.id,
			revision: summary.revision,
			start: text.indexOf(summary.marker),
			end: text.indexOf(summary.marker) + summary.marker.length,
		}));
		assert.equal(store.resolve(identities, text).length, 2);
	} finally {
		delete globalThis.__composerReferenceVscodeMock;
		await loaded.dispose();
	}
});
