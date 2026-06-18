/**
 * Retry Extension
 *
 * Demonstrates a /retry command that re-sends the last user prompt while
 * removing the original error response from both context and the UI.
 *
 * Usage:
 *   /retry           Retry the last user message (removing error response)
 *
 * ## How it works
 *
 * 1. Walks the current session branch backwards to find the last user message
 * 2. Uses ctx.fork() with position: "before" to create a new session that
 *    excludes both the user message and the following assistant response
 * 3. In the withSession callback, resends the original prompt (including
 *    any image attachments) via sendUserMessage()
 *
 * This is a simpler alternative to /fork: instead of showing a message
 * selector and requiring the user to pick a message, /retry automatically
 * targets the most recent user message.
 *
 * ## Extension pattern demonstrated
 *
 * - pi.registerCommand() for a user-facing slash command
 * - ctx.waitForIdle() to ensure the agent is not streaming
 * - ctx.sessionManager.getBranch() to inspect the session tree
 * - ctx.fork() with position: "before" and withSession callback
 * - ctx.ui.notify() for user feedback
 *
 * Copy to ~/.pi/agent/extensions/ or .pi/extensions/ to use.
 */

import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";

/** Determine whether a user message has any content worth retrying. */
function hasRetryableContent(content: string | (TextContent | ImageContent)[]): boolean {
	if (typeof content === "string") return content.trim().length > 0;
	return content.some((c) => c.type === "text" && c.text.trim().length > 0);
}

/**
 * Walk the current branch (root-first order) in reverse to find the
 * last user message on the active leaf path.
 */
function findLastUserEntry(
	branch: SessionEntry[],
): (SessionEntry & { type: "message"; message: { role: "user" } }) | undefined {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "message" && entry.message.role === "user") {
			return entry as SessionEntry & { type: "message"; message: { role: "user" } };
		}
	}
	return undefined;
}

export default function retryExtension(pi: ExtensionAPI) {
	pi.registerCommand("retry", {
		description: "Retry the last prompt without the previous error response",
		handler: async (_args, ctx) => {
			await ctx.waitForIdle();

			const branch = ctx.sessionManager.getBranch();
			const lastUserEntry = findLastUserEntry(branch);

			if (!lastUserEntry || !hasRetryableContent(lastUserEntry.message.content)) {
				ctx.ui.notify("Nothing to retry — no user message found on the current branch.", "info");
				return;
			}

			// Preserve the full content (text + images) from the original message
			const userContent = lastUserEntry.message.content;

			const result = await ctx.fork(lastUserEntry.id, {
				position: "before",
				withSession: async (newCtx) => {
					await newCtx.sendUserMessage(userContent);
				},
			});

			if (result.cancelled) {
				ctx.ui.notify("Retry cancelled by an extension.", "warning");
			}
		},
	});
}
