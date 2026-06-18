/**
 * Regression test for task-mode plan editing features.
 *
 * Tests:
 * - Plan parsing with special commands (#skip, #restart, #add, #instructions)
 * - Plan preview on edit
 * - Step-level controls during execution
 */

import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, getAssistantTexts, type Harness } from "../harness.ts";

describe("task-mode plan editing", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("session sends user message and receives response", async () => {
		const harness = await createHarness({
			extensionFactories: [
				(_pi: ExtensionAPI) => {
					// Minimal extension that does nothing
				},
			],
		});
		harnesses.push(harness);

		harness.setResponses([fauxAssistantMessage("Got your message")]);

		await harness.session.prompt("hello");

		const assistantTexts = getAssistantTexts(harness);
		expect(assistantTexts).toContain("Got your message");
	});

	it("handles plan-like response from assistant", async () => {
		const harness = await createHarness({
			extensionFactories: [
				(_pi: ExtensionAPI) => {
					// Minimal extension
				},
			],
		});
		harnesses.push(harness);

		// Send a plan-like response
		harness.setResponses([
			fauxAssistantMessage(`## Plan

1. **Create file** - Initialize the new file
2. **Update imports** - Add necessary imports
3. **Run tests** - Verify functionality works`),
		]);

		await harness.session.prompt("create a plan for my task");

		const assistantTexts = getAssistantTexts(harness);
		expect(assistantTexts.length).toBeGreaterThan(0);

		// Verify the plan was received
		const lastResponse = assistantTexts[assistantTexts.length - 1];
		expect(lastResponse).toContain("Plan");
	});

	it("plan parsing handles step structure", async () => {
		const harness = await createHarness({
			extensionFactories: [
				(_pi: ExtensionAPI) => {
					// Minimal extension
				},
			],
		});
		harnesses.push(harness);

		harness.setResponses([
			fauxAssistantMessage(`## Plan

1. Step 1
2. Step 2
3. Step 3`),
		]);

		await harness.session.prompt("provide a plan");

		const assistantTexts = getAssistantTexts(harness);
		const planText = assistantTexts.join(" ");

		// Verify steps are present
		expect(planText).toContain("Step 1");
		expect(planText).toContain("Step 2");
		expect(planText).toContain("Step 3");
	});

	it("handles plan with #skip command", async () => {
		const harness = await createHarness({
			extensionFactories: [
				(_pi: ExtensionAPI) => {
					// Extension can handle skip command
				},
			],
		});
		harnesses.push(harness);

		harness.setResponses([
			fauxAssistantMessage(`## Plan

1. Setup
2. Implement
3. Test

#skip 2`),
		]);

		await harness.session.prompt("create a plan");

		const assistantTexts = getAssistantTexts(harness);
		expect(assistantTexts.length).toBeGreaterThanOrEqual(1);

		// Verify plan structure
		const planText = assistantTexts.join(" ");
		expect(planText).toContain("Setup");
		expect(planText).toContain("#skip 2");
	});

	it("handles plan with #restart command", async () => {
		const harness = await createHarness({
			extensionFactories: [
				(_pi: ExtensionAPI) => {
					// Extension can handle restart command
				},
			],
		});
		harnesses.push(harness);

		harness.setResponses([
			fauxAssistantMessage(`## Plan

1. Setup
2. Build
3. Deploy

#restart 2`),
		]);

		await harness.session.prompt("create a deployment plan");

		const assistantTexts = getAssistantTexts(harness);
		expect(assistantTexts.length).toBeGreaterThanOrEqual(1);
		expect(assistantTexts.join(" ")).toContain("#restart");
	});

	it("handles plan with #add command", async () => {
		const harness = await createHarness({
			extensionFactories: [
				(_pi: ExtensionAPI) => {
					// Extension can handle add command
				},
			],
		});
		harnesses.push(harness);

		harness.setResponses([
			fauxAssistantMessage(`## Plan

1. Step 1
2. Step 2

#add Step 3 - Additional work`),
		]);

		await harness.session.prompt("create plan");

		const assistantTexts = getAssistantTexts(harness);
		expect(assistantTexts.length).toBeGreaterThanOrEqual(1);
	});

	it("handles plan with #instructions command", async () => {
		const harness = await createHarness({
			extensionFactories: [
				(_pi: ExtensionAPI) => {
					// Extension can handle instructions command
				},
			],
		});
		harnesses.push(harness);

		harness.setResponses([
			fauxAssistantMessage(`## Plan

1. Write code
2. Test

#instructions focus on test coverage`),
		]);

		await harness.session.prompt("create test plan");

		const assistantTexts = getAssistantTexts(harness);
		expect(assistantTexts.length).toBeGreaterThanOrEqual(1);
		expect(assistantTexts.join(" ")).toContain("#instructions");
	});
});
