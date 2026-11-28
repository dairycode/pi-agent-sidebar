import assert from "node:assert/strict";
import test from "node:test";
import { loadBundledModule } from "../../helpers/load-bundled-module.mjs";

async function loadValidation() {
	return loadBundledModule({
		entry: "src/rpc/rpcValidation.ts",
		name: "validation",
	});
}

test("Pi snapshot validation accepts supported records", async () => {
	const loaded = await loadValidation();
	try {
		assert.equal(
			loaded.module.parsePiState({ sessionId: "session", isStreaming: false })
				.sessionId,
			"session",
		);
		assert.deepEqual(
			loaded.module.parseMessagesResponse({
				messages: [
					{
						role: "assistant",
						content: [{ type: "text", text: "hello" }],
					},
				],
			}),
			[
				{
					role: "assistant",
					content: [{ type: "text", text: "hello" }],
				},
			],
		);
	} finally {
		await loaded.dispose();
	}
});

test("Pi snapshot validation rejects malformed shapes and oversized content", async () => {
	const loaded = await loadValidation();
	try {
		assert.throws(() => loaded.module.parsePiState(null), /must be an object/iu);
		assert.throws(
			() => loaded.module.parseMessagesResponse({ messages: "not-an-array" }),
			/must be an array/iu,
		);
		assert.throws(
			() =>
				loaded.module.parseMessagesResponse({
					messages: [
						{
							role: "assistant",
							content: [{ type: "text", text: "x".repeat(1_000_001) }],
						},
					],
				}),
			/is too large/iu,
		);
		assert.throws(
			() =>
				loaded.module.validateRpcEvent({
					type: "message_update",
					message: 3,
				}),
			/must be an object/iu,
		);
	} finally {
		await loaded.dispose();
	}
});

test("message_update validates delta events and keeps legacy message shape", async () => {
	const loaded = await loadValidation();
	try {
		// pi >= 0.84 streams deltas without a cumulative message snapshot.
		loaded.module.validateRpcEvent({
			type: "message_update",
			assistantMessageEvent: {
				type: "text_delta",
				contentIndex: 1,
				delta: "Hello",
			},
		});
		loaded.module.validateRpcEvent({
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex: 1,
				toolCall: {
					type: "toolCall",
					id: "call_1",
					name: "bash",
					arguments: { command: "ls" },
				},
			},
		});
		// No delta payload at all must not fail the stream.
		loaded.module.validateRpcEvent({ type: "message_update" });
		// A malformed delta payload still fails.
		assert.throws(
			() =>
				loaded.module.validateRpcEvent({
					type: "message_update",
					assistantMessageEvent: 3,
				}),
			/must be an object/iu,
		);
		// Older binaries that still send a cumulative message are validated.
		assert.throws(
			() =>
				loaded.module.validateRpcEvent({
					type: "message_update",
					message: { role: 3 },
				}),
			/must be a string/iu,
		);
	} finally {
		await loaded.dispose();
	}
});

test("command validation keeps usable rows and drops unusable ones", async () => {
	const loaded = await loadValidation();
	try {
		const commands = loaded.module.parseCommandsResponse({
			commands: [
				{
					name: "session-name",
					description: "Set or clear session name",
					source: "extension",
					path: "/home/user/.pi/agent/extensions/session.ts",
				},
				{ name: "fix-tests", source: "prompt", location: "project" },
				{ name: "skill:brave-search", source: "skill", location: "user" },
			],
		});
		assert.deepEqual(
			commands.map((command) => command.name),
			["session-name", "fix-tests", "skill:brave-search"],
		);
		assert.equal(commands[0].description, "Set or clear session name");
		assert.equal(commands[1].location, "project");
		assert.equal(commands[1].description, undefined);

		// A source pi adds later must survive: the panel should lose the grouping
		// header, not the row.
		assert.equal(
			loaded.module.parseCommandsResponse({
				commands: [{ name: "future", source: "workflow" }],
			})[0].source,
			"workflow",
		);

		// One malformed entry must not blank the whole list.
		assert.deepEqual(
			loaded.module
				.parseCommandsResponse({
					commands: [
						{ description: "no name at all" },
						{ name: "" },
						{ name: 42 },
						{ name: "x".repeat(513) },
						{ name: "keeper" },
					],
				})
				.map((command) => command.name),
			["keeper"],
		);
	} finally {
		await loaded.dispose();
	}
});

test("session change results separate cancellation from failure fields", async () => {
	const loaded = await loadValidation();
	try {
		const { parseSessionChangeResult } = loaded.module;
		// pi reports extension cancellation as a successful response carrying
		// `data.cancelled`, so the parser must surface it as data, not an error.
		assert.deepEqual(parseSessionChangeResult({ cancelled: true }), {
			cancelled: true,
		});
		assert.deepEqual(parseSessionChangeResult({ cancelled: false }), {
			cancelled: false,
		});
		// `fork` echoes the forked prompt text alongside the cancellation flag.
		assert.deepEqual(
			parseSessionChangeResult({ text: "original prompt", cancelled: true }),
			{ text: "original prompt", cancelled: true },
		);
		// `set_session_name` answers with no data at all.
		assert.deepEqual(parseSessionChangeResult(undefined), {});
		assert.deepEqual(parseSessionChangeResult(null), {});
		assert.throws(
			() => parseSessionChangeResult({ cancelled: "yes" }),
			/must be a boolean/iu,
		);
		assert.throws(
			() => parseSessionChangeResult({ text: 42 }),
			/must be a string/iu,
		);
	} finally {
		await loaded.dispose();
	}
});

test("fork candidates keep opaque entry ids and reject inferred identities", async () => {
	const loaded = await loadValidation();
	try {
		const { parseForkMessagesResponse } = loaded.module;
		// Shape captured from a live `get_fork_messages` probe.
		assert.deepEqual(
			parseForkMessagesResponse({
				messages: [
					{ entryId: "user-one", text: "First prompt" },
					{ entryId: "user-two", text: "Second prompt" },
				],
			}),
			[
				{ entryId: "user-one", text: "First prompt" },
				{ entryId: "user-two", text: "Second prompt" },
			],
		);
		// An empty prompt is legitimate; a missing or blank id is not, because it
		// cannot be used as a fork cursor.
		assert.deepEqual(
			parseForkMessagesResponse({
				messages: [{ entryId: "user-one", text: "" }],
			}),
			[{ entryId: "user-one", text: "" }],
		);
		assert.throws(
			() => parseForkMessagesResponse({ messages: [{ text: "no id" }] }),
			/must be a string/iu,
		);
		assert.throws(
			() =>
				parseForkMessagesResponse({
					messages: [{ entryId: "", text: "blank id" }],
				}),
			/must not be empty/iu,
		);
		assert.throws(
			() =>
				parseForkMessagesResponse({
					messages: [
						{ entryId: "dup", text: "first" },
						{ entryId: "dup", text: "second" },
					],
				}),
			/duplicated/iu,
		);
		assert.throws(
			() =>
				parseForkMessagesResponse({
					messages: [{ entryId: "user-one", text: "x", timestamp: -1 }],
				}),
			/non-negative epoch-millisecond integer/iu,
		);
		assert.throws(
			() => parseForkMessagesResponse({ messages: "nope" }),
			/must be an array/iu,
		);
	} finally {
		await loaded.dispose();
	}
});

test("state and stats reject nonsense counters but keep null context usage", async () => {
	const loaded = await loadValidation();
	try {
		const { parsePiState, parsePiStats } = loaded.module;
		assert.equal(parsePiState({ messageCount: 4 }).messageCount, 4);
		assert.throws(
			() => parsePiState({ messageCount: -1 }),
			/non-negative integer/iu,
		);
		assert.throws(
			() => parsePiState({ pendingMessageCount: 1.5 }),
			/non-negative integer/iu,
		);
		// pi reports null context usage right after compaction; that must survive so
		// the UI can say "unavailable" instead of showing a fake 0%.
		const stats = parsePiStats({
			userMessages: 5,
			assistantMessages: 5,
			toolResults: 12,
			toolCalls: 12,
			totalMessages: 22,
			cost: 0.45,
			contextUsage: { tokens: null, contextWindow: 200000, percent: null },
		});
		assert.equal(stats.contextUsage.tokens, null);
		assert.equal(stats.contextUsage.percent, null);
		assert.equal(stats.userMessages, 5);
		assert.throws(
			() => parsePiStats({ toolCalls: -3 }),
			/non-negative integer/iu,
		);
	} finally {
		await loaded.dispose();
	}
});

test("message timestamps must be epoch milliseconds", async () => {
	const loaded = await loadValidation();
	try {
		const { parseMessagesResponse } = loaded.module;
		assert.equal(
			parseMessagesResponse({
				messages: [{ role: "user", content: "hi", timestamp: 1767323041000 }],
			})[0].timestamp,
			1767323041000,
		);
		// An ISO string here would be an entry timestamp, not a message timestamp.
		assert.throws(
			() =>
				parseMessagesResponse({
					messages: [{ role: "user", timestamp: "2026-01-02T03:04:01.000Z" }],
				}),
			/epoch-millisecond/iu,
		);
	} finally {
		await loaded.dispose();
	}
});

test("the message window keeps the newest messages and counts the rest", async () => {
	const loaded = await loadValidation();
	try {
		const { parseMessagesWindow } = loaded.module;
		const messages = Array.from({ length: 10 }, (_value, index) => ({
			role: "user",
			content: `m${index}`,
			timestamp: index + 1,
		}));

		const tail = parseMessagesWindow({ messages }, 4);
		assert.deepEqual(
			tail.messages.map((message) => message.timestamp),
			[7, 8, 9, 10],
		);
		assert.equal(tail.omittedCount, 6);

		// A window that covers the list omits nothing.
		const whole = parseMessagesWindow({ messages }, 10);
		assert.equal(whole.messages.length, 10);
		assert.equal(whole.omittedCount, 0);
		assert.equal(parseMessagesWindow({ messages }, 99).omittedCount, 0);

		// A limit of zero is a legal, entirely omitted window rather than an error.
		const empty = parseMessagesWindow({ messages }, 0);
		assert.deepEqual(empty.messages, []);
		assert.equal(empty.omittedCount, 10);

		// The unwindowed parser is the same code path, so it must still see everything.
		assert.equal(loaded.module.parseMessagesResponse({ messages }).length, 10);
	} finally {
		await loaded.dispose();
	}
});

test("a window skips validation for the messages it drops", async () => {
	const loaded = await loadValidation();
	try {
		const { parseMessagesWindow } = loaded.module;
		// Windowing before validation is the point of the function: a long session is
		// thousands of objects to check, and the ones outside the window are never
		// shown. The tradeoff is deliberate — corruption that far back is dropped
		// silently, which costs the reader nothing they could have seen.
		const messages = [
			{ role: "user", content: "old", timestamp: "2026-01-02T03:04:01.000Z" },
			{ role: "user", content: "new", timestamp: 2 },
		];
		const window = parseMessagesWindow({ messages }, 1);
		assert.equal(window.omittedCount, 1);
		assert.equal(window.messages[0].timestamp, 2);

		// Inside the window the error is still raised, and it names the message's
		// position in the original list rather than its offset in the window.
		assert.throws(() => parseMessagesWindow({ messages }, 2), /messages\[0\]/u);
		assert.throws(() => parseMessagesWindow({ messages: "nope" }, 5), /array/iu);
	} finally {
		await loaded.dispose();
	}
});

test("a window carries the session's opening prompt as a title seed", async () => {
	const loaded = await loadValidation();
	try {
		const { parseMessagesWindow } = loaded.module;
		const opening = {
			role: "user",
			content: [
				{ type: "text", text: "<pi-context>file.ts</pi-context>" },
				{ type: "text", text: "what does this do?" },
			],
			timestamp: 1,
		};
		const messages = [
			opening,
			{ role: "assistant", content: "reading it", timestamp: 2 },
			{ role: "user", content: "thanks", timestamp: 3 },
		];

		// The seed comes off the head the window drops, and its text blocks are joined
		// the way the webview joins them.
		const windowed = parseMessagesWindow({ messages }, 1);
		assert.equal(windowed.omittedCount, 2);
		assert.equal(
			windowed.titleSeed,
			"<pi-context>file.ts</pi-context>\nwhat does this do?",
		);

		// A window that already reaches the first message needs no seed; the webview
		// reads that prompt from `messages` itself.
		assert.equal(parseMessagesWindow({ messages }, 3).titleSeed, undefined);
		assert.equal(parseMessagesWindow({ messages }, 99).titleSeed, undefined);

		// The first *user* message is the seed, not the first entry of any role, and a
		// later prompt is never promoted in its place.
		assert.equal(
			parseMessagesWindow(
				{
					messages: [
						{ role: "assistant", content: "hi", timestamp: 0 },
						...messages,
					],
				},
				1,
			).titleSeed,
			"<pi-context>file.ts</pi-context>\nwhat does this do?",
		);
		// An opening prompt with no text of its own leaves the title to the window
		// rather than to whatever the reader asked next.
		assert.equal(
			parseMessagesWindow(
				{
					messages: [
						{
							role: "user",
							content: [{ type: "image", data: "AA==" }],
							timestamp: 1,
						},
						...messages,
					],
				},
				1,
			).titleSeed,
			undefined,
		);

		// A head the window parser would refuse is read leniently here instead: it is
		// outside the window, and old corruption must not fail every snapshot.
		assert.equal(
			parseMessagesWindow(
				{ messages: [{ role: 7, content: null }, ...messages] },
				1,
			).titleSeed,
			"<pi-context>file.ts</pi-context>\nwhat does this do?",
		);
		assert.equal(
			parseMessagesWindow(
				{ messages: [{ role: "user", content: 42, timestamp: 1 }, ...messages] },
				1,
			).titleSeed,
			undefined,
		);
	} finally {
		await loaded.dispose();
	}
});

test("command validation rejects malformed envelopes and oversized fields", async () => {
	const loaded = await loadValidation();
	try {
		assert.throws(
			() => loaded.module.parseCommandsResponse(null),
			/must be an object/iu,
		);
		assert.throws(
			() => loaded.module.parseCommandsResponse({ commands: "nope" }),
			/must be an array/iu,
		);
		assert.throws(
			() =>
				loaded.module.parseCommandsResponse({
					commands: Array.from({ length: 2_001 }, (_value, index) => ({
						name: `command-${index}`,
					})),
				}),
			/exceeds the 2000-item limit/iu,
		);
		assert.throws(
			() =>
				loaded.module.parseCommandsResponse({
					commands: [{ name: "big", description: "x".repeat(8 * 1024 + 1) }],
				}),
			/is too large/iu,
		);
		assert.throws(
			() =>
				loaded.module.parseCommandsResponse({
					commands: [{ name: "bad-source", source: 7 }],
				}),
			/must be a string/iu,
		);
	} finally {
		await loaded.dispose();
	}
});

test("parseUserMessageImages extracts image blocks for the requested entry only", async () => {
	const loaded = await loadValidation();
	try {
		const entries = [
			{
				type: "message",
				id: "entry-1",
				message: {
					role: "user",
					content: [
						{ type: "text", text: "with image" },
						{ type: "image", data: "aGk=", mimeType: "image/png" },
					],
				},
			},
			{
				type: "message",
				id: "entry-2",
				message: {
					role: "user",
					content: [{ type: "image", data: "eA==", mimeType: "image/jpeg" }],
				},
			},
		];
		assert.deepEqual(loaded.module.parseUserMessageImages({ entries }, "entry-1"), [
			{ data: "aGk=", mimeType: "image/png" },
		]);
		// A non-user message with the requested id yields nothing; damaged blocks
		// are skipped instead of failing the fork.
		assert.deepEqual(
			loaded.module.parseUserMessageImages(
				{
					entries: [
						{
							type: "message",
							id: "entry-1",
							message: {
								role: "assistant",
								content: [{ type: "image", data: "eA==", mimeType: "image/png" }],
							},
						},
					],
				},
				"entry-1",
			),
			[],
		);
		assert.deepEqual(
			loaded.module.parseUserMessageImages(
				{
					entries: [
						{
							type: "message",
							id: "entry-1",
							message: {
								role: "user",
								content: [
									{ type: "image", data: "", mimeType: "image/png" },
									{ type: "text", text: "no images" },
								],
							},
						},
					],
				},
				"entry-1",
			),
			[],
		);
		assert.deepEqual(
			loaded.module.parseUserMessageImages({ entries: [] }, "entry-1"),
			[],
		);
	} finally {
		await loaded.dispose();
	}
});
