/**
 * Retry Extension
 *
 * Provides a /retry command that re-sends the last user message while
 * removing the original message and its assistant response from context
 * and the UI display.
 *
 * Usage:
 *   /retry           Retry the last user message (removing error response)
 *
 * This uses session forking internally: it creates a new session branched
 * before the last user message, then resends the original prompt.
 */

import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";

/** Determine whether a user message has any content worth retrying. */
function hasRetryableContent(
	content: string | (TextContent | ImageContent)[],
): boolean {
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

			// Preserve the full content (text + images) from the original message.
			// sendUserMessage accepts string | (TextContent | ImageContent)[],
			// so if the original was a content array with images, they are retained.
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