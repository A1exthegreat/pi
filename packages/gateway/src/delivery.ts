import type {
	AgentOutputEvent,
	AgentOutputHandler,
	DeliveryTarget,
	HomeChannel,
	OutboundMessage,
	PlatformAdapter,
	PlatformType,
	SendResult,
	SessionSource,
} from "./types.ts";

// ── Silence detection ────────────────────────────────────────────────────

const SILENCE_PATTERNS = [
	/^[\s*_~`]*\(?\s*(silent|silence|no\s+response|no\s+reply)\s*\.?\)?[\s*_~`]*$/i,
	/^[\s*_~`]*[\u{1F507}.…]+[\s*_~`]*$/u,
];

function isSilenceNarration(text: string): boolean {
	const stripped = text.trim();
	if (!stripped || stripped.length > 64) return false;
	return SILENCE_PATTERNS.some((r) => r.test(stripped));
}

// ── Delivery router ──────────────────────────────────────────────────────

export class DeliveryRouter {
	private adapters = new Map<PlatformType, PlatformAdapter>();
	private homeChannels = new Map<PlatformType, HomeChannel>();

	/** Register a platform adapter for delivery */
	registerAdapter(adapter: PlatformAdapter): void {
		this.adapters.set(adapter.platform, adapter);
	}

	/** Remove a platform adapter */
	unregisterAdapter(platform: PlatformType): void {
		this.adapters.delete(platform);
	}

	/** Set a home channel for cron delivery */
	setHomeChannel(platform: PlatformType, target: string): void {
		this.homeChannels.set(platform, { platform, target });
	}

	/**
	 * Route agent output to the appropriate target(s).
	 *
	 * Delivery order:
	 * 1. If `source` is provided, reply to the source chat
	 * 2. If `target` is an explicit platform:chatId, send there
	 * 3. If `target` is "origin", treat as source-based reply
	 * 4. Fall back to home channel for the source platform
	 */
	async route(text: string, target: DeliveryTarget | "origin", source?: SessionSource): Promise<SendResult[]> {
		if (isSilenceNarration(text)) {
			return [];
		}

		const results: SendResult[] = [];

		if (source && (target === "origin" || this.isOriginTarget(target, source))) {
			const adapter = this.adapters.get(source.platform);
			if (adapter) {
				const result = await adapter.sendMessage({
					target: source.chatId,
					text,
				});
				results.push(result);
			}
			return results;
		}

		if (typeof target === "object" && target.platform) {
			const adapter = this.adapters.get(target.platform);
			if (adapter) {
				const result = await adapter.sendMessage({
					target: target.target,
					text,
					replyTo: target.replyTo,
				});
				results.push(result);
				return results;
			}
		}

		// Fallback to home channel
		if (source) {
			const home = this.homeChannels.get(source.platform);
			if (home) {
				const adapter = this.adapters.get(home.platform);
				if (adapter) {
					const result = await adapter.sendMessage({
						target: home.target,
						text,
					});
					results.push(result);
				}
			}
		}

		return results;
	}

	/**
	 * Create an AgentOutputHandler that routes streaming text to chat.
	 *
	 * Accumulates text deltas and sends completed messages on turn_end.
	 * For platforms that support streaming edit, sends progress updates.
	 */
	createStreamingHandler(target: DeliveryTarget | "origin", source?: SessionSource): AgentOutputHandler {
		let accumulatedText = "";
		let lastSentLength = 0;
		const sendThreshold = 500; // Send updates every ~500 chars

		return async (event: AgentOutputEvent) => {
			switch (event.type) {
				case "text_delta":
					accumulatedText += event.delta;
					break;

				case "turn_end":
					if (accumulatedText.trim()) {
						await this.route(accumulatedText.trim(), target, source);
					}
					accumulatedText = "";
					lastSentLength = 0;
					break;

				case "tool_start":
					// Optionally send "[Running: toolName]" to chat
					break;

				case "error":
					if (event.message.trim()) {
						await this.route(`❌ ${event.message}`, target, source);
					}
					break;
			}
		};
	}

	private isOriginTarget(target: DeliveryTarget | "origin", source: SessionSource): boolean {
		if (target === "origin") return true;
		return target.platform === source.platform && target.target === source.chatId;
	}
}
