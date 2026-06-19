import { describe, expect, it } from "vitest";
import { DeliveryRouter } from "../src/delivery.ts";
import type { InboundMessage } from "../src/types.ts";

describe("DeliveryRouter", () => {
	it("should route to source chat when target is 'origin'", async () => {
		const router = new DeliveryRouter();

		const sentMessages: Array<{ target: string; text: string }> = [];
		router.registerAdapter({
			platform: "feishu",
			displayName: "Feishu",
			async connect() {},
			async disconnect() {},
			onMessage() {},
			onEvent() {},
			async sendMessage(msg) {
				sentMessages.push({ target: msg.target, text: msg.text });
				return { success: true };
			},
			async sendTypingIndicator() {},
			connected: true,
		});

		const source = {
			platform: "feishu" as const,
			chatId: "chat-123",
			userId: "user-1",
			userName: "Alice",
			chatName: "",
			isGroup: false,
		};

		await router.route("Hello world", "origin", source);

		expect(sentMessages).toHaveLength(1);
		expect(sentMessages[0].target).toBe("chat-123");
		expect(sentMessages[0].text).toBe("Hello world");
	});

	it("should not route silence narrations", async () => {
		const router = new DeliveryRouter();

		let sent = false;
		router.registerAdapter({
			platform: "feishu",
			displayName: "Feishu",
			async connect() {},
			async disconnect() {},
			onMessage() {},
			onEvent() {},
			async sendMessage() {
				sent = true;
				return { success: true };
			},
			async sendTypingIndicator() {},
			connected: true,
		});

		const source = {
			platform: "feishu" as const,
			chatId: "c1",
			userId: "u1",
			userName: "Alice",
			chatName: "",
			isGroup: false,
		};

		await router.route("silent", "origin", source);
		expect(sent).toBe(false);

		await router.route("*(silent)*", "origin", source);
		expect(sent).toBe(false);

		await router.route("no reply", "origin", source);
		expect(sent).toBe(false);
	});

	it("should route to explicit target", async () => {
		const router = new DeliveryRouter();

		const sentMessages: Array<{ target: string; text: string }> = [];
		router.registerAdapter({
			platform: "telegram",
			displayName: "Telegram",
			async connect() {},
			async disconnect() {},
			onMessage() {},
			onEvent() {},
			async sendMessage(msg) {
				sentMessages.push({ target: msg.target, text: msg.text });
				return { success: true };
			},
			async sendTypingIndicator() {},
			connected: true,
		});

		await router.route("Status update", { platform: "telegram", target: "channel-42" });

		expect(sentMessages).toHaveLength(1);
		expect(sentMessages[0].target).toBe("channel-42");
	});
});
