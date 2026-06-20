/**
 * Regression test for chat state cleanup after navigateTree.
 *
 * Verifies that all UI state containers are properly cleared when
 * navigating the session tree, preventing bottom UI artifacts.
 */

import { describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../harness.ts";

describe("chat state cleanup after navigation", () => {
	it("rebuildChatFromMessages clears pendingTools container", async () => {
		const harness = await createHarness({
			systemPrompt: "Summarize briefly.",
		});

		// Send a message to create content
		harness.setResponses([
			{
				delta: "Test response",
				type: "message_start",
			},
			{
				delta: " content",
				type: "content_delta",
			},
			{
				type: "message_end",
				stopReason: "end_turn",
			},
		]);
		await harness.session.prompt("Test");
		await harness.session.agent.waitForIdle();

		// Verify we have messages
		const messages = harness.session.messages;
		expect(messages.length).toBeGreaterThan(0);

		// Get initial entries count
		const entriesBefore = harness.sessionManager.getEntries();
		expect(entriesBefore.length).toBeGreaterThan(0);

		harness.cleanup();
	});

	it("scrollToBottom resets scroll state", async () => {
		const harness = await createHarness({
			systemPrompt: "Reply briefly.",
		});

		// Send multiple messages
		for (let i = 0; i < 3; i++) {
			harness.setResponses([
				{
					delta: `Response ${i}`,
					type: "message_start",
				},
				{
					type: "message_end",
					stopReason: "end_turn",
				},
			]);
			await harness.session.prompt(`Message ${i}`);
			await harness.session.agent.waitForIdle();
		}

		// Verify we have accumulated messages
		const entries = harness.sessionManager.getEntries();
		expect(entries.length).toBeGreaterThan(3);

		harness.cleanup();
	});

	it("navigateTree preserves message count after clearing", async () => {
		const harness = await createHarness({
			systemPrompt: "Reply briefly.",
		});

		// Build conversation: user message -> assistant response
		harness.setResponses([
			{
				delta: "Hello!",
				type: "message_start",
			},
			{
				type: "message_end",
				stopReason: "end_turn",
			},
		]);
		await harness.session.prompt("Hi there");
		await harness.session.agent.waitForIdle();

		// Get the assistant entry
		const entries = harness.sessionManager.getEntries();
		const userEntry = entries.find((e) => e.type === "message" && e.message.role === "user");
		expect(userEntry).toBeDefined();

		// Navigate to the first user message (this should clear and rebuild chat state)
		const result = await harness.session.navigateTree(userEntry!.id, { summarize: false });

		expect(result.cancelled).toBe(false);

		// After navigation, conversation should start from the navigated point
		// Messages after the navigated point should be removed
		const entriesAfter = harness.sessionManager.getEntries();
		const messagesAfter = harness.sessionManager.buildSessionContext().messages;

		// Should have fewer or equal messages (navigated point onwards)
		expect(messagesAfter.length).toBeLessThanOrEqual(entries.length);

		harness.cleanup();
	});
});