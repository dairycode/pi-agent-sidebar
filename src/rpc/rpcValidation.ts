import { contentText } from "../../shared/messageContent.js";
import type {
	ForkCandidate,
	JsonRecord,
	PiCommand,
	PiContentBlock,
	PiMessage,
	PiModel,
	PiSessionChangeResult,
	PiState,
	PiStats,
} from "../../shared/protocol.js";

const MAX_MESSAGES = 5_000;
const MAX_CONTENT_BLOCKS = 10_000;
const MAX_MODELS = 1_000;
const MAX_COMMANDS = 2_000;
const MAX_FORK_CANDIDATES = 5_000;
const MAX_SESSION_ENTRY_ID_LENGTH = 512;
const MAX_COMMAND_NAME_LENGTH = 512;
const MAX_COMMAND_DESCRIPTION_LENGTH = 8 * 1024;
const MAX_THINKING_LEVELS = 100;
const MAX_TEXT_LENGTH = 1_000_000;
const MAX_IMAGE_DATA_LENGTH = 16 * 1024 * 1024 + 16;

export class ProtocolValidationError extends Error {}

export function parsePiState(value: unknown): PiState {
	const state = record(value, "state");
	optionalString(state.sessionFile, "state.sessionFile", 32 * 1024);
	optionalString(state.sessionId, "state.sessionId", 512);
	optionalString(state.sessionName, "state.sessionName", 8 * 1024);
	optionalString(state.thinkingLevel, "state.thinkingLevel", 128);
	optionalBoolean(state.isStreaming, "state.isStreaming");
	optionalBoolean(state.isCompacting, "state.isCompacting");
	optionalNonNegativeInteger(state.messageCount, "state.messageCount");
	optionalNonNegativeInteger(
		state.pendingMessageCount,
		"state.pendingMessageCount",
	);
	optionalNullableNumber(state.contextPercent, "state.contextPercent");
	if (state.model !== undefined && state.model !== null)
		parsePiModel(state.model);
	return state as PiState;
}

export function parseMessagesResponse(value: unknown): PiMessage[] {
	return parseMessagesWindow(value, Number.POSITIVE_INFINITY).messages;
}

/** A tail of a message list, plus how many older messages were left behind. */
export interface MessageWindow {
	messages: PiMessage[];
	omittedCount: number;
	/**
	 * Text of the session's first user message, when the window left it out.
	 *
	 * The session title is derived from that prompt and the webview only sees the
	 * window, so the host reads it off the list it still holds. Read without
	 * validation, deliberately: the head of a long session is old enough that a
	 * malformed message there must not fail every snapshot — the same reason this
	 * function skips validating what it drops. Anything unreadable yields
	 * undefined, and the webview falls back to the oldest user message it can see.
	 */
	titleSeed?: string;
}

/**
 * As `parseMessagesResponse`, but validates and returns only the newest `limit`
 * messages.
 *
 * pi's `get_messages` has no pagination, so a bound has to be applied here. Doing
 * it before validation rather than after is the point: a long session is
 * thousands of messages, and `parsePiMessage` builds a fresh object for every one
 * of them, which the extension host pays for on each snapshot.
 */
export function parseMessagesWindow(
	value: unknown,
	limit: number,
): MessageWindow {
	const response = record(value, "messages response");
	const all = array(response.messages, "messages", MAX_MESSAGES);
	const start = Math.max(0, all.length - Math.max(0, limit));
	return {
		messages: all
			.slice(start)
			.map((message, index) =>
				parsePiMessage(message, `messages[${start + index}]`),
			),
		omittedCount: start,
		titleSeed: start > 0 ? firstUserMessageText(all, start) : undefined,
	};
}

/**
 * Text of the first user message in `messages[0..end)`, read leniently.
 *
 * The webview derives the title from the same text when the message is still
 * inside its window, so the joining rule is shared with it rather than repeated.
 */
function firstUserMessageText(
	messages: unknown[],
	end: number,
): string | undefined {
	for (let index = 0; index < end; index += 1) {
		const value = messages[index];
		if (!value || typeof value !== "object" || Array.isArray(value)) continue;
		const message = value as JsonRecord;
		if (message.role !== "user") continue;
		const text = contentText(message.content);
		// A prompt with no text at all (an image-only message) leaves the title to the
		// window rather than to whatever the reader asked next.
		return text.length > 0 ? text : undefined;
	}
	return undefined;
}

export function parseModelsResponse(value: unknown): PiModel[] {
	const response = record(value, "models response");
	return array(response.models, "models", MAX_MODELS).map((model) =>
		parsePiModel(model),
	);
}

export function parseThinkingLevelsResponse(value: unknown): string[] {
	const response = record(value, "thinking-levels response");
	return array(response.levels, "levels", MAX_THINKING_LEVELS).map(
		(level, index) => string(level, `levels[${index}]`, 128),
	);
}

/**
 * Extracts the command fields the sidebar renders.
 *
 * Rows missing a usable `name` are dropped rather than throwing: a single
 * malformed entry from an extension should not blank the entire command list.
 * Unknown `source`/`location` values pass through untouched so a newly added
 * pi command kind only loses its grouping header.
 */
export function parseCommandsResponse(value: unknown): PiCommand[] {
	const response = record(value, "commands response");
	const commands: PiCommand[] = [];
	for (const [index, entry] of array(
		response.commands,
		"commands",
		MAX_COMMANDS,
	).entries()) {
		const command = record(entry, `commands[${index}]`);
		const name = command.name;
		if (
			typeof name !== "string" ||
			name.length === 0 ||
			name.length > MAX_COMMAND_NAME_LENGTH
		) {
			continue;
		}
		const parsed: PiCommand = { ...command, name };
		parsed.description = optionalString(
			command.description,
			`commands[${index}].description`,
			MAX_COMMAND_DESCRIPTION_LENGTH,
		);
		parsed.source = optionalString(
			command.source,
			`commands[${index}].source`,
			128,
		);
		parsed.location = optionalString(
			command.location,
			`commands[${index}].location`,
			128,
		);
		parsed.path = optionalString(
			command.path,
			`commands[${index}].path`,
			32 * 1024,
		);
		commands.push(parsed);
	}
	return commands;
}

export function parsePiStats(value: unknown): PiStats {
	const stats = record(value, "session stats");
	optionalNumber(stats.cost, "stats.cost");
	optionalNonNegativeInteger(stats.totalMessages, "stats.totalMessages");
	optionalNonNegativeInteger(stats.userMessages, "stats.userMessages");
	optionalNonNegativeInteger(stats.assistantMessages, "stats.assistantMessages");
	optionalNonNegativeInteger(stats.toolResults, "stats.toolResults");
	optionalNonNegativeInteger(stats.toolCalls, "stats.toolCalls");
	if (stats.contextUsage !== undefined) {
		const usage = record(stats.contextUsage, "stats.contextUsage");
		optionalNullableNumber(usage.tokens, "stats.contextUsage.tokens");
		optionalNumber(usage.contextWindow, "stats.contextUsage.contextWindow");
		optionalNullableNumber(usage.percent, "stats.contextUsage.percent");
	}
	if (stats.tokens !== undefined) {
		const tokens = record(stats.tokens, "stats.tokens");
		for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"]) {
			optionalNumber(tokens[key], `stats.tokens.${key}`);
		}
	}
	return stats as PiStats;
}

export function parseSessionChangeResult(
	value: unknown,
): PiSessionChangeResult {
	if (value === undefined || value === null) return {};
	const result = record(value, "session change response");
	optionalBoolean(result.cancelled, "session change response.cancelled");
	optionalString(result.text, "session change response.text", MAX_TEXT_LENGTH);
	optionalString(result.sessionId, "session change response.sessionId", 512);
	optionalString(
		result.sessionFile,
		"session change response.sessionFile",
		32 * 1024,
	);
	return result as PiSessionChangeResult;
}

/**
 * Parses the stable identities pi returns for its fork picker. The text is a
 * display/copy value; `entryId` remains the only value suitable for a fork
 * command.
 */
export function parseForkMessagesResponse(value: unknown): ForkCandidate[] {
	const response = record(value, "fork-messages response");
	const candidates: ForkCandidate[] = [];
	const ids = new Set<string>();
	for (const [index, item] of array(
		response.messages,
		"fork-messages.messages",
		MAX_FORK_CANDIDATES,
	).entries()) {
		const candidate = record(item, `fork-messages.messages[${index}]`);
		const entryId = nonEmptyString(
			candidate.entryId,
			`fork-messages.messages[${index}].entryId`,
			MAX_SESSION_ENTRY_ID_LENGTH,
		);
		if (ids.has(entryId))
			throw new ProtocolValidationError(
				`fork-messages.messages[${index}].entryId is duplicated.`,
			);
		ids.add(entryId);
		const text = string(
			candidate.text,
			`fork-messages.messages[${index}].text`,
			MAX_TEXT_LENGTH,
		);
		optionalTimestamp(
			candidate.timestamp,
			`fork-messages.messages[${index}].timestamp`,
		);
		candidates.push({ ...candidate, entryId, text });
	}
	return candidates;
}

/**
 * Extracts the images attached to one user message from a `get_entries`
 * response. Fork candidates and the fork result carry text only, so restoring
 * a forked message's image attachments needs this second, public RPC keyed by
 * the entry id the fork started from. Damaged or unknown blocks are skipped:
 * the restore is best-effort and must not fail the fork.
 */
export function parseUserMessageImages(
	value: unknown,
	entryId: string,
): Array<{ mimeType: string; data: string }> {
	const response = record(value, "entries response");
	const images: Array<{ mimeType: string; data: string }> = [];
	for (const [index, item] of array(
		response.entries,
		"entries.entries",
		MAX_MESSAGES,
	).entries()) {
		const entry = record(item, `entries.entries[${index}]`);
		if (entry.id !== entryId) continue;
		const message = record(entry.message, `entries.entries[${index}].message`);
		if (message.role !== "user") break;
		if (!Array.isArray(message.content)) break;
		for (const block of message.content) {
			if (!block || typeof block !== "object" || Array.isArray(block)) {
				continue;
			}
			if (block.type !== "image") continue;
			if (
				typeof block.mimeType !== "string" ||
				block.mimeType.length === 0 ||
				typeof block.data !== "string" ||
				block.data.length === 0 ||
				block.data.length > MAX_IMAGE_DATA_LENGTH
			) {
				continue;
			}
			images.push({ mimeType: block.mimeType, data: block.data });
		}
		break;
	}
	return images;
}

export function validateRpcEvent(event: JsonRecord): JsonRecord {
	const type = optionalString(event.type, "event.type", 128);
	if (!type) throw new ProtocolValidationError("Pi event is missing a type.");
	if (["message_start", "message_end"].includes(type)) {
		parsePiMessage(event.message, `${type}.message`);
	}
	if (type === "message_update") {
		// pi streams message updates as deltas (`assistantMessageEvent`) rather
		// than cumulative message snapshots. `message` may still appear when
		// talking to an older binary, so validate it when present.
		if (event.message !== undefined) {
			parsePiMessage(event.message, "message_update.message");
		}
		parseAssistantMessageEvent(event.assistantMessageEvent);
	}
	if (type.startsWith("tool_execution_")) {
		optionalString(event.toolCallId, `${type}.toolCallId`, 512);
		optionalString(event.toolName, `${type}.toolName`, 512);
	}
	return event;
}

/**
 * Validates a `message_update` delta payload. The field is optional so a
 * bare event (no delta yet) cannot fail the whole stream.
 */
function parseAssistantMessageEvent(value: unknown): void {
	if (value === undefined || value === null) return;
	const label = "message_update.assistantMessageEvent";
	const delta = record(value, label);
	optionalString(delta.type, `${label}.type`, 128);
	optionalNumber(delta.contentIndex, `${label}.contentIndex`);
	optionalString(delta.delta, `${label}.delta`, MAX_TEXT_LENGTH);
	optionalString(delta.content, `${label}.content`, MAX_TEXT_LENGTH);
	if (delta.toolCall !== undefined) {
		const toolCall = record(delta.toolCall, `${label}.toolCall`);
		optionalString(toolCall.id, `${label}.toolCall.id`, 512);
		optionalString(toolCall.name, `${label}.toolCall.name`, 512);
	}
}

function parsePiMessage(value: unknown, label = "message"): PiMessage {
	const message = record(value, label);
	string(message.role, `${label}.role`, 128);
	optionalTimestamp(message.timestamp, `${label}.timestamp`);
	optionalString(message.toolCallId, `${label}.toolCallId`, 512);
	optionalString(message.toolName, `${label}.toolName`, 512);
	optionalString(message.errorMessage, `${label}.errorMessage`, MAX_TEXT_LENGTH);
	optionalString(message.command, `${label}.command`, MAX_TEXT_LENGTH);
	optionalString(message.output, `${label}.output`, MAX_TEXT_LENGTH);
	optionalString(message.summary, `${label}.summary`, MAX_TEXT_LENGTH);
	if (message.content !== undefined) {
		if (typeof message.content === "string") {
			string(message.content, `${label}.content`, MAX_TEXT_LENGTH);
		} else {
			for (const [index, block] of array(
				message.content,
				`${label}.content`,
				MAX_CONTENT_BLOCKS,
			).entries()) {
				parseContentBlock(block, `${label}.content[${index}]`);
			}
		}
	}
	return message as PiMessage;
}

function parseContentBlock(value: unknown, label: string): PiContentBlock {
	const block = record(value, label);
	string(block.type, `${label}.type`, 128);
	optionalString(block.text, `${label}.text`, MAX_TEXT_LENGTH);
	optionalString(block.thinking, `${label}.thinking`, MAX_TEXT_LENGTH);
	optionalString(block.data, `${label}.data`, MAX_IMAGE_DATA_LENGTH);
	optionalString(block.mimeType, `${label}.mimeType`, 128);
	optionalString(block.id, `${label}.id`, 512);
	optionalString(block.name, `${label}.name`, 512);
	if (block.arguments !== undefined)
		record(block.arguments, `${label}.arguments`);
	return block as PiContentBlock;
}

function parsePiModel(value: unknown): PiModel {
	const model = record(value, "model");
	string(model.id, "model.id", 512);
	string(model.name, "model.name", 512);
	string(model.provider, "model.provider", 512);
	optionalBoolean(model.reasoning, "model.reasoning");
	optionalNumber(model.contextWindow, "model.contextWindow");
	return model as PiModel;
}

function record(value: unknown, label: string): JsonRecord {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new ProtocolValidationError(`${label} must be an object.`);
	}
	return value as JsonRecord;
}

function array(value: unknown, label: string, maxLength: number): unknown[] {
	if (!Array.isArray(value)) {
		throw new ProtocolValidationError(`${label} must be an array.`);
	}
	if (value.length > maxLength) {
		throw new ProtocolValidationError(
			`${label} exceeds the ${maxLength}-item limit.`,
		);
	}
	return value;
}

function string(value: unknown, label: string, maxLength: number): string {
	if (typeof value !== "string") {
		throw new ProtocolValidationError(`${label} must be a string.`);
	}
	if (value.length > maxLength) {
		throw new ProtocolValidationError(`${label} is too large.`);
	}
	return value;
}

function optionalString(
	value: unknown,
	label: string,
	maxLength: number,
): string | undefined {
	return value === undefined ? undefined : string(value, label, maxLength);
}

function nonEmptyString(
	value: unknown,
	label: string,
	maxLength: number,
): string {
	const parsed = string(value, label, maxLength);
	if (parsed.length === 0)
		throw new ProtocolValidationError(`${label} must not be empty.`);
	return parsed;
}

function optionalBoolean(value: unknown, label: string): void {
	if (value !== undefined && typeof value !== "boolean") {
		throw new ProtocolValidationError(`${label} must be a boolean.`);
	}
}

function optionalNumber(value: unknown, label: string): void {
	if (
		value !== undefined &&
		(typeof value !== "number" || !Number.isFinite(value))
	) {
		throw new ProtocolValidationError(`${label} must be a finite number.`);
	}
}

function optionalNonNegativeInteger(value: unknown, label: string): void {
	if (
		value !== undefined &&
		(typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
	) {
		throw new ProtocolValidationError(`${label} must be a non-negative integer.`);
	}
}

function optionalTimestamp(value: unknown, label: string): void {
	if (
		value !== undefined &&
		(typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
	) {
		throw new ProtocolValidationError(
			`${label} must be a non-negative epoch-millisecond integer.`,
		);
	}
}

function optionalNullableNumber(value: unknown, label: string): void {
	if (value !== null) optionalNumber(value, label);
}
