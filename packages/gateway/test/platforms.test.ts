import { describe, expect, it } from "vitest";
import { messageDeduplicator } from "../src/platforms/base.ts";

describe("messageDeduplicator", () => {
	it("should deduplicate messages", () => {
		const dedup = messageDeduplicator(10, 60_000);

		expect(dedup.has("msg-1")).toBe(false);
		dedup.add("msg-1");
		expect(dedup.has("msg-1")).toBe(true);

		// Different message
		expect(dedup.has("msg-2")).toBe(false);
	});

	it("should evict oldest entries when at capacity", () => {
		const dedup = messageDeduplicator(3, 60_000);

		dedup.add("a");
		dedup.add("b");
		dedup.add("c");
		expect(dedup.size()).toBe(3);

		// Add one more, should evict "a"
		dedup.add("d");
		expect(dedup.has("a")).toBe(false);
		expect(dedup.has("b")).toBe(true);
		expect(dedup.size()).toBe(3);
	});

	it("should expire entries after TTL", async () => {
		const dedup = messageDeduplicator(10, 10); // 10ms TTL

		dedup.add("msg-1");
		expect(dedup.has("msg-1")).toBe(true);

		await new Promise((r) => setTimeout(r, 20));
		expect(dedup.has("msg-1")).toBe(false);
	});
});

describe("BasePlatformAdapter", () => {
	it("should emit messages to handlers", async () => {
		const { BasePlatformAdapter } = await import("../src/platforms/base.ts");

		class TestAdapter extends BasePlatformAdapter {
			platform = "test" as const;
			displayName = "Test";

			async connect() {
				this.setConnected(true);
			}
			async disconnect() {
				this.setConnected(false);
			}
			async sendMessage() {
				return { success: true };
			}
			async sendTypingIndicator() {}
		}

		const adapter = new TestAdapter();
		const received: string[] = [];

		adapter.onMessage(async (msg) => {
			received.push(msg.text);
		});

		await (adapter as any).emitMessage({
			messageId: "1",
			text: "hello",
			source: { platform: "test", chatId: "c1", userId: "u1", userName: "", chatName: "", isGroup: false },
			images: [],
			timestamp: Date.now(),
			isDirectMention: true,
			isDM: true,
			rawType: "text",
		});

		expect(received).toEqual(["hello"]);

		// Duplicate should be skipped
		await (adapter as any).emitMessage({
			messageId: "1",
			text: "hello again",
			source: { platform: "test", chatId: "c1", userId: "u1", userName: "", chatName: "", isGroup: false },
			images: [],
			timestamp: Date.now(),
			isDirectMention: true,
			isDM: true,
			rawType: "text",
		});

		expect(received).toEqual(["hello"]);
	});
});
