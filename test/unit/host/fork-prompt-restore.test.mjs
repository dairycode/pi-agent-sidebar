import assert from "node:assert/strict";
import test from "node:test";
import { loadBundledModule } from "../../helpers/load-bundled-module.mjs";

async function loadRestore() {
	return loadBundledModule({
		entry: "src/services/forkPromptRestore.ts",
		name: "fork-prompt-restore",
	});
}

test("splitInjectedContext separates the injected block from the reader's input", async () => {
	const loaded = await loadRestore();
	try {
		assert.deepEqual(
			loaded.module.splitInjectedContext(
				'<pi-context>\n- file: {"path":"/w/a.ts"}\n</pi-context>\n\n@src/a.ts hello',
			),
			{
				contextBlock: '\n- file: {"path":"/w/a.ts"}\n',
				userText: "@src/a.ts hello",
			},
		);
		assert.deepEqual(loaded.module.splitInjectedContext("plain text"), {
			contextBlock: "",
			userText: "plain text",
		});
	} finally {
		await loaded.dispose();
	}
});

test("restoreSkillCommand collapses an expanded skill block back to its command", async () => {
	const loaded = await loadRestore();
	try {
		const block =
			'<skill name="code-review" location="/skills/code-review/SKILL.md">\nReferences are relative to /skills/code-review.\n\n# Code Review\n\nBody text.\n</skill>';
		assert.equal(loaded.module.restoreSkillCommand(block), "/skill:code-review");
		assert.equal(
			loaded.module.restoreSkillCommand(`${block}\n\nFocus on security`),
			"/skill:code-review Focus on security",
		);
		// Partial or embedded blocks are not commands; leave them untouched.
		assert.equal(
			loaded.module.restoreSkillCommand(
				'see <skill name="x" location="y">\nbody\n</skill> tail',
			),
			'see <skill name="x" location="y">\nbody\n</skill> tail',
		);
		assert.equal(
			loaded.module.restoreSkillCommand("/skill:code-review"),
			"/skill:code-review",
		);
	} finally {
		await loaded.dispose();
	}
});

test("singleLine collapses a stored prompt to one readable row", async () => {
	const loaded = await loadRestore();
	try {
		assert.equal(
			loaded.module.singleLine(
				'<pi-context>\n- file: {}\n</pi-context>\n\n@src/a.ts go',
			),
			"@src/a.ts go",
		);
		assert.equal(
			loaded.module.singleLine(
				'<skill name="code-review" location="/s/SKILL.md">\nbody\n</skill>',
			),
			"/skill:code-review",
		);
		const collapsed = loaded.module.singleLine("word ".repeat(100));
		assert.equal(collapsed.length, 300);
		assert.ok(collapsed.endsWith("…"));
	} finally {
		await loaded.dispose();
	}
});

test("stripPlaceholderPrompt clears surrogate sentences only when context restored", async () => {
	const loaded = await loadRestore();
	try {
		const { stripPlaceholderPrompt, PLACEHOLDER_PROMPTS } = loaded.module;
		for (const placeholder of Object.values(PLACEHOLDER_PROMPTS)) {
			assert.equal(stripPlaceholderPrompt(placeholder, true), "");
			assert.equal(stripPlaceholderPrompt(placeholder, false), placeholder);
		}
		// The reader's own text survives even when attachments restore.
		assert.equal(stripPlaceholderPrompt("测试", true), "测试");
		assert.equal(stripPlaceholderPrompt("", true), "");
	} finally {
		await loaded.dispose();
	}
});
