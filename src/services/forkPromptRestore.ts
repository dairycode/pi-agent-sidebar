/**
 * Reverse mappings for the transformations a prompt goes through on its way
 * into pi's session file, so a forked prompt can return to the composer as the
 * reader's own input instead of the model-facing text.
 *
 * Two shapes are undone here:
 * - the `<pi-context>` block this extension prepends when a message carries
 *   references;
 * - the `<skill ...>` block pi expands from a `/skill:name` command, mirroring
 *   pi's own `parseSkillBlock`: the block spans the whole message, with
 *   optional free text after one blank line.
 */

import { PLACEHOLDER_PROMPTS } from "./promptBuilder.js";

export { PLACEHOLDER_PROMPTS };

const PLACEHOLDER_SET: ReadonlySet<string> = new Set(
	Object.values(PLACEHOLDER_PROMPTS),
);

export function splitInjectedContext(text: string): {
	contextBlock: string;
	userText: string;
} {
	const match = /^<pi-context>([\s\S]*?)<\/pi-context>\s*/u.exec(text);
	if (!match) return { contextBlock: "", userText: text };
	return {
		contextBlock: match[1] ?? "",
		userText: text.slice(match[0].length),
	};
}

export function restoreSkillCommand(text: string): string {
	const match =
		/^<skill name="([^"]+)" location="[^"]*">\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]+))?$/u.exec(
			text,
		);
	if (!match) return text;
	const name = match[1] ?? "";
	const userMessage = match[2]?.trim();
	return userMessage ? `/skill:${name} ${userMessage}` : `/skill:${name}`;
}

/**
 * A prompt that carried only attachments/references was sent with one of the
 * PLACEHOLDER_PROMPTS surrogate sentences as its text. On fork restore, put
 * the reader's actual (empty) input back instead of the surrogate sentence.
 */
export function stripPlaceholderPrompt(
	userText: string,
	hasRestoredContext: boolean,
): string {
	return hasRestoredContext && PLACEHOLDER_SET.has(userText) ? "" : userText;
}

/** Collapses a stored prompt to one line for a QuickPick row. */
export function singleLine(text: string, maxLength = 300): string {
	const collapsed = restoreSkillCommand(splitInjectedContext(text).userText)
		.replace(/\s+/gu, " ")
		.trim();
	return collapsed.length > maxLength
		? `${collapsed.slice(0, maxLength - 1)}\u2026`
		: collapsed;
}
