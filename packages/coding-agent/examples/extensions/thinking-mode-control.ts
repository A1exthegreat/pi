/**
 * Thinking Mode Control Extension
 *
 * Demonstrates how extensions can control thinking block display mode
 * using `ctx.ui.setThinkingMode()`.
 *
 * Usage:
 *   pi --extension examples/extensions/thinking-mode-control.ts
 *
 * Behavior:
 *   - Automatically sets thinking to "collapsed" mode on session start
 *   - Provides /thinking-mode command to switch between modes
 *
 * Commands:
 *   /thinking-mode show      - Show thinking content directly
 *   /thinking-mode collapsed - Show expandable [+] label (default)
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type ThinkingMode = "show" | "collapsed";

const MODE_LABELS: Record<ThinkingMode, string> = {
	show: "show",
	collapsed: "collapsed",
};

export default function (pi: ExtensionAPI) {
	let currentMode: ThinkingMode = "collapsed";

	const applyMode = (ctx: ExtensionContext, mode: ThinkingMode) => {
		currentMode = mode;
		ctx.ui.setThinkingMode(mode);

		const messages: Record<ThinkingMode, string> = {
			show: "Thinking: shown directly",
			collapsed: "Thinking: collapsed (click [+] to expand)",
		};
		ctx.ui.notify(messages[mode], "info");
	};

	pi.on("session_start", async (_event, ctx) => {
		// Set default mode to collapsed when session starts
		applyMode(ctx, "collapsed");
	});

	pi.registerCommand("thinking-mode", {
		description: "Control thinking display mode. Usage: /thinking-mode [show|collapsed]",
		handler: async (args, ctx) => {
			const modeArg = args.trim().toLowerCase();

			if (!modeArg) {
				// Show current mode
				ctx.ui.notify(`Current thinking mode: ${MODE_LABELS[currentMode]}`, "info");
				return;
			}

			if (modeArg === "show" || modeArg === "s") {
				applyMode(ctx, "show");
			} else if (modeArg === "collapsed" || modeArg === "c" || modeArg === "hide" || modeArg === "h") {
				applyMode(ctx, "collapsed");
			} else {
				ctx.ui.notify(`Invalid mode: ${modeArg}. Use: show or collapsed`, "error");
			}
		},
	});
}
