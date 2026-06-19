/**
 * Retry Resend Extension
 *
 * Provides `/retry` command that resends the last user message:
 * - Navigates back to before the original user message
 * - Marks the skipped messages as "retried" (they don't appear in LLM context)
 * - Original messages persist in session history for /tree viewing
 * - Puts the user message text in the editor for easy resend
 *
 * The resend feature allows the user to re-ask a question or re-run a task
 * without the error messages from the previous attempt cluttering context.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	/** Register /retry command */
	pi.registerCommand("retry", {
		description: "Resend the last user message without the previous attempt in context",
		async handler(_args, ctx) {
			// Get the current branch and leaf
			const currentLeafId = ctx.sessionManager.getLeafId();
			if (!currentLeafId) {
				ctx.ui.notify("No active session", "warning");
				return;
			}

			const branch = ctx.sessionManager.getBranch();

			// Find the last user message by walking backward from leaf
			let userMessageEntry: { id: string; text: string; parentId: string | null } | null = null;

			for (let i = branch.length - 1; i >= 0; i--) {
				const entry = branch[i];
				if (entry.type === "message" && entry.message.role === "user") {
					// Extract text content
					const content = entry.message.content;
					let text = "";
					if (typeof content === "string") {
						text = content;
					} else if (Array.isArray(content)) {
						text = content
							.filter((c): c is { type: "text"; text: string } => c.type === "text")
							.map((c) => c.text)
							.join("");
					}

					if (text.trim()) {
						userMessageEntry = {
							id: entry.id,
							text,
							parentId: entry.parentId,
						};
					}
					break;
				}
			}

			if (!userMessageEntry) {
				ctx.ui.notify("No user message to retry", "warning");
				return;
			}

			// Check if we're already at the user message position
			if (userMessageEntry.id === currentLeafId) {
				// Already at user message - put text in editor for resend
				ctx.ui.setEditorText(userMessageEntry.text);
				ctx.ui.notify("Press Enter to resend the message", "info");
				return;
			}

			// Find entries between user message (exclusive) and current leaf (inclusive)
			// These will be marked as "retried"
			const retriedEntryIds: string[] = [];
			let foundUserMessage = false;
			for (const entry of branch) {
				if (entry.id === userMessageEntry.id) {
					foundUserMessage = true;
					continue;
				}
				if (foundUserMessage) {
					retriedEntryIds.push(entry.id);
				}
			}

			// Mark skipped entries as "retried" so they're excluded from LLM context
			// but still visible in /tree for manual review
			if (retriedEntryIds.length > 0) {
				for (const entryId of retriedEntryIds) {
					pi.setLabel(entryId, "retried");
				}
				// Also mark the user message itself as retried
				pi.setLabel(userMessageEntry.id, "retried");
			}

			// Navigate to before the user message (its parent)
			// This creates a fork point where the user can resend
			const parentId = userMessageEntry.parentId ?? "";
			await ctx.navigateTree(parentId, {});

			// Put the user message text in the editor for easy resend
			// User can edit it or press Enter to resend as-is
			ctx.ui.setEditorText(userMessageEntry.text);

			const message =
				retriedEntryIds.length > 0
					? `Retry: press Enter to resend. ${retriedEntryIds.length + 1} message(s) marked as "retried" (hidden from context)`
					: "Retry: press Enter to resend";
			ctx.ui.notify(message, "info");
		},
	});
}
