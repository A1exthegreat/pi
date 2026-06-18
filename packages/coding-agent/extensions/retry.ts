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

import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";

/** Extract text content from a user message's content field. */
function extractUserMessageText(content: string | Array<{ type: string; text?: string }>): string {
	if (typeof content === "string") return content;
	return content.filter((c): c is { type: "text"; text: string } => c.type === "text").map((c) => c.text).join("");
}

export default function retryExtension(pi: ExtensionAPI) {
	pi.registerCommand("retry", {
		description: "Retry the last prompt without the previous error response",
		handler: async (_args, ctx) => {
			await ctx.waitForIdle();

			// Walk the current branch from leaf to root to find the last user message
			const branch = ctx.sessionManager.getBranch();
			let lastUserEntry:
				| { entry: SessionEntry & { type: "message"; message: { role: "user" } }; text: string }
				| undefined;

			for (let i = branch.length - 1; i >= 0; i--) {
				const entry = branch[i];
				if (entry.type === "message" && entry.message.role === "user") {
					const text = extractUserMessageText(entry.message.content);
					if (text) {
						lastUserEntry = {
							entry: entry as SessionEntry & { type: "message"; message: { role: "user" } },
							text,
						};
					}
					break;
				}
			}

			if (!lastUserEntry) {
				ctx.ui.notify("Nothing to retry — no user message found on the current branch.", "info");
				return;
			}

			const userText = lastUserEntry.text;

			// Fork before the last user message, then resend it.
			// This creates a new session file with all entries up to (but not including)
			// the last user message, effectively removing both the user message and
			// any subsequent assistant response from context and the UI.
			const result = await ctx.fork(lastUserEntry.entry.id, {
				position: "before",
				withSession: async (newCtx) => {
					await newCtx.sendUserMessage(userText);
				},
			});

			if (result.cancelled) {
				ctx.ui.notify("Retry cancelled by an extension.", "warning");
			}
		},
	});
}