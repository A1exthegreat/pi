/**
 * Retry Command Extension
 *
 * Adds a /retry command that resends the last user message.
 * Useful when the agent's response was unsatisfactory and you want it to try again.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.registerCommand("retry", {
		description: "Resend the last user message",
		handler: async (_args, ctx) => {
			await ctx.waitForIdle();

			const entries = ctx.sessionManager.getEntries();
			let lastUserMessage: { content: string | Array<{ type: string; text?: string }> } | null = null;

			for (let i = entries.length - 1; i >= 0; i--) {
				const entry = entries[i];
				if (entry.type === "message" && entry.message.role === "user") {
					lastUserMessage = entry.message as { content: string | Array<{ type: string; text?: string }> };
					break;
				}
			}

			if (!lastUserMessage) {
				ctx.ui.notify("No user message to retry", "warning");
				return;
			}

			pi.sendUserMessage(lastUserMessage.content);
			ctx.ui.notify("Retrying last message...", "info");
		},
	});
}