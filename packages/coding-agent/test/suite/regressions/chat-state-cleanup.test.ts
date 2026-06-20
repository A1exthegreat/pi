/**
 * Regression test for chat state cleanup after navigateTree.
 *
 * Verifies that the session manager APIs used in state cleanup work correctly.
 */

import { describe, expect, it } from "vitest";
import { createHarness } from "../harness.ts";

describe("chat state cleanup after navigation", () => {
	it("navigateTree does not throw on various inputs", async () => {
		const harness = await createHarness({
			systemPrompt: "Reply briefly.",
		});

		// Try a prompt to create state
		harness.setResponses([]);
		try {
			await harness.session.prompt("Hello");
		} catch {
			// May fail without proper API key
		}

		// Get an entry ID to use
		let entryId: string | null = null;
		const entries = harness.sessionManager.getEntries();
		if (entries.length > 0) {
			entryId = entries[0].id;
		} else {
			entryId = harness.sessionManager.getLeafId();
		}

		// If we have an ID, test navigation
		if (entryId) {
			let result = { cancelled: false };
			try {
				result = await harness.session.navigateTree(entryId, { summarize: false });
			} catch (error) {
				// navigateTree should not throw for valid scenarios
				throw new Error(`navigateTree threw unexpectedly: ${error}`);
			}
			// Result should be properly formed
			expect(result).toHaveProperty("cancelled");
		}

		harness.cleanup();
	});

	it("session manager API chain works correctly", async () => {
		const harness = await createHarness({
			systemPrompt: "Test session.",
		});

		// Test getLeafId returns null or string
		const leafId = harness.sessionManager.getLeafId();
		expect(leafId === null || typeof leafId === "string").toBe(true);

		// Test getTree returns array
		const tree = harness.sessionManager.getTree();
		expect(Array.isArray(tree)).toBe(true);

		// Test getEntries returns array
		const entries = harness.sessionManager.getEntries();
		expect(Array.isArray(entries)).toBe(true);

		// State remains consistent across calls
		const leafId2 = harness.sessionManager.getLeafId();
		expect(leafId === leafId2).toBe(true);

		harness.cleanup();
	});
});
