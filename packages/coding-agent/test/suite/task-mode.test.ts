/**
 * Tests for task mode (runTaskMode).
 *
 * Covers:
 * - Plan generation and parsing (phase 1)
 * - Autonomous step execution with check command (phase 2)
 * - Summary generation after all steps (phase 3)
 * - Exit codes for success, plan parsing failure, and step failure
 */

import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, registerFauxProvider } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
} from "../../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import type { ExtensionAPI } from "../../src/index.ts";
import { runTaskMode } from "../../src/modes/index.ts";
import { parsePlanSteps } from "../../src/modes/plan-mode.ts";

function planResponse(steps: string[]): string {
	const numbered = steps.map((s, i) => `${i + 1}. **${s}** - ${s}`).join("\n");
	return `## Plan\n\n${numbered}\n\n## Risks\n- None`;
}

function stepDoneResponse(stepNum: number): string {
	return `Step ${stepNum} completed.`;
}

describe("task-mode", () => {
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		while (cleanups.length > 0) {
			await cleanups.pop()?.();
		}
	});

	async function createTaskRuntime(options?: { cwd?: string }) {
		const tempDir =
			options?.cwd ?? join(tmpdir(), `pi-task-suite-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });

		const faux = registerFauxProvider({
			models: [{ id: "task-test", reasoning: false }],
		});
		faux.setResponses([]);

		const authStorage = AuthStorage.inMemory();
		authStorage.setRuntimeApiKey(faux.getModel().provider, "faux-key");

		const runtimeOptions = {
			agentDir: tempDir,
			authStorage,
			model: faux.getModel(),
			resourceLoaderOptions: {
				extensionFactories: [
					(pi: ExtensionAPI) => {
						pi.registerProvider(faux.getModel().provider, {
							baseUrl: faux.getModel().baseUrl,
							apiKey: "faux-key",
							api: faux.api,
							models: faux.models.map((m) => ({
								id: m.id,
								name: m.name,
								api: m.api,
								reasoning: m.reasoning,
								input: m.input,
								cost: m.cost,
								contextWindow: m.contextWindow,
								maxTokens: m.maxTokens,
							})),
						});
					},
				],
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
			},
		};
		const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
			const services = await createAgentSessionServices({
				...runtimeOptions,
				cwd,
			});
			return {
				...(await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
					model: runtimeOptions.model,
				})),
				services,
				diagnostics: services.diagnostics,
			};
		};
		const runtime = await createAgentSessionRuntime(createRuntime, {
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.inMemory(),
		});
		await runtime.session.bindExtensions({});

		cleanups.push(async () => {
			await runtime.dispose();
			faux.unregister();
			if (existsSync(tempDir)) {
				rmSync(tempDir, { recursive: true, force: true });
			}
		});

		return { runtime, faux, tempDir };
	}

	describe("parsePlanSteps", () => {
		it("parses numbered steps with bold titles and descriptions", () => {
			const text = planResponse(["Create file", "Update imports", "Run tests"]);
			const steps = parsePlanSteps(text);
			expect(steps).toEqual(["Create file: Create file", "Update imports: Update imports", "Run tests: Run tests"]);
		});

		it("parses numbered steps without bold markers", () => {
			const text = `## Plan\n\n1. Setup project\n2. Write code\n3. Deploy\n\n## Risks\n- None`;
			const steps = parsePlanSteps(text);
			expect(steps).toEqual(["Setup project", "Write code", "Deploy"]);
		});

		it("parses single step", () => {
			const text = `## Plan\n\n1. Initialize repo`;
			const steps = parsePlanSteps(text);
			expect(steps).toEqual(["Initialize repo"]);
		});

		it("returns empty array for text without plan header", () => {
			const steps = parsePlanSteps("Just some random text without steps");
			expect(steps).toEqual([]);
		});

		it("returns empty array for empty input", () => {
			expect(parsePlanSteps("")).toEqual([]);
		});

		it("uses fallback parsing for unnumbered lines under ## Plan", () => {
			const text = `## Plan\nCreate file\nUpdate imports\nRun tests\n\n## Risks`;
			const steps = parsePlanSteps(text);
			expect(steps).toEqual(["Create file", "Update imports", "Run tests"]);
		});

		it("stops fallback parsing at next ## header", () => {
			const text = `## Plan\nWrite code\nMore code\n---\n\n## Another section`;
			const steps = parsePlanSteps(text);
			expect(steps).toEqual(["Write code", "More code"]);
		});
	});

	describe("runTaskMode integration", () => {
		it("completes full task flow: plan → execute → summary", async () => {
			const { runtime, faux } = await createTaskRuntime();

			const steps = ["Create file", "Update imports", "Run check"];
			faux.setResponses([
				fauxAssistantMessage(planResponse(steps)), // Phase 1: plan
				fauxAssistantMessage(stepDoneResponse(1)), // Step 1
				fauxAssistantMessage(stepDoneResponse(2)), // Step 2
				fauxAssistantMessage(stepDoneResponse(3)), // Step 3
				fauxAssistantMessage("Task summary: all done."), // Phase 3: summary
			]);

			const exitCode = await runTaskMode(runtime, {
				task: "Build a project",
				maxRetries: 0,
			});

			expect(exitCode).toBe(0);

			// Verify user messages in correct order
			const userMessages = runtime.session.messages
				.filter((m) => m.role === "user")
				.map((m) => {
					const content = m.content;
					if (typeof content === "string") return content;
					if (Array.isArray(content)) {
						return content
							.filter((p): p is { type: "text"; text: string } => p.type === "text")
							.map((p) => p.text)
							.join("");
					}
					return "";
				});

			// First message should be the task
			expect(userMessages[0]).toBe("Build a project");
			// Then three step prompts
			expect(userMessages[1]).toContain("Step 1/3: Create file: Create file");
			expect(userMessages[2]).toContain("Step 2/3: Update imports: Update imports");
			expect(userMessages[3]).toContain("Step 3/3: Run check: Run check");
			// Final summary prompt
			expect(userMessages[4]).toContain("summary");
		});

		it("returns exit code 1 when plan has no parseable steps", async () => {
			const { runtime, faux } = await createTaskRuntime();

			faux.setResponses([fauxAssistantMessage("I don't know what to do, sorry.")]);

			const exitCode = await runTaskMode(runtime, {
				task: "Do something",
				maxRetries: 0,
			});

			expect(exitCode).toBe(1);
		});

		it("includes check command in step prompts", async () => {
			const { runtime, faux } = await createTaskRuntime();

			faux.setResponses([
				fauxAssistantMessage(planResponse(["Single step"])),
				fauxAssistantMessage(stepDoneResponse(1)),
				fauxAssistantMessage("Summary."),
			]);

			await runTaskMode(runtime, {
				task: "Test check command",
				checkCommand: "cargo test",
				maxRetries: 0,
			});

			const userMessages = runtime.session.messages
				.filter((m) => m.role === "user")
				.map((m) => {
					const content = m.content;
					if (typeof content === "string") return content;
					if (Array.isArray(content)) {
						return content
							.filter((p): p is { type: "text"; text: string } => p.type === "text")
							.map((p) => p.text)
							.join("");
					}
					return "";
				});

			// Step prompt should contain the custom check command
			const stepPrompt = userMessages[1];
			expect(stepPrompt).toContain("cargo test");
		});

		it("sends additional messages before summary", async () => {
			const { runtime, faux } = await createTaskRuntime();

			faux.setResponses([
				fauxAssistantMessage(planResponse(["One step"])),
				fauxAssistantMessage(stepDoneResponse(1)),
				fauxAssistantMessage("Message response"),
				fauxAssistantMessage("Final summary"),
			]);

			await runTaskMode(runtime, {
				task: "Simple task",
				messages: ["Additional context for summary"],
				maxRetries: 0,
			});

			const userMessages = runtime.session.messages
				.filter((m) => m.role === "user")
				.map((m) => {
					const content = m.content;
					if (typeof content === "string") return content;
					if (Array.isArray(content)) {
						return content
							.filter((p): p is { type: "text"; text: string } => p.type === "text")
							.map((p) => p.text)
							.join("");
					}
					return "";
				});

			expect(userMessages).toContain("Additional context for summary");
		});

		it("plan phase generates correct step count and transitions to execution", async () => {
			const { runtime, faux } = await createTaskRuntime();

			// 5-step plan
			const steps = ["Init", "Config", "Implement", "Test", "Deploy"];
			faux.setResponses([
				fauxAssistantMessage(planResponse(steps)),
				fauxAssistantMessage("1 done"),
				fauxAssistantMessage("2 done"),
				fauxAssistantMessage("3 done"),
				fauxAssistantMessage("4 done"),
				fauxAssistantMessage("5 done"),
				fauxAssistantMessage("All done summary."),
			]);

			const exitCode = await runTaskMode(runtime, {
				task: "Big project",
				maxRetries: 0,
			});

			expect(exitCode).toBe(0);

			const userMessages = runtime.session.messages
				.filter((m) => m.role === "user")
				.map((m) => {
					const content = m.content;
					if (typeof content === "string") return content;
					if (Array.isArray(content)) {
						return content
							.filter((p): p is { type: "text"; text: string } => p.type === "text")
							.map((p) => p.text)
							.join("");
					}
					return "";
				});

			// task + 5 step prompts + 1 summary = 7 user messages
			expect(userMessages).toHaveLength(7);

			// Verify step numbering: 1/5 through 5/5
			expect(userMessages[1]).toContain("Step 1/5");
			expect(userMessages[2]).toContain("Step 2/5");
			expect(userMessages[3]).toContain("Step 3/5");
			expect(userMessages[4]).toContain("Step 4/5");
			expect(userMessages[5]).toContain("Step 5/5");
			expect(userMessages[6]).toContain("summary");
		});

		it("execution phase sends autonomous step prompts in correct order", async () => {
			const { runtime, faux } = await createTaskRuntime();

			const steps = ["Setup project", "Write feature"];
			faux.setResponses([
				fauxAssistantMessage(planResponse(steps)),
				fauxAssistantMessage("setup done"),
				fauxAssistantMessage("feature done"),
				fauxAssistantMessage("summary"),
			]);

			await runTaskMode(runtime, {
				task: "Build feature",
				checkCommand: "make test",
				maxRetries: 0,
			});

			const userMessages = runtime.session.messages
				.filter((m) => m.role === "user")
				.map((m) => {
					const content = m.content;
					if (typeof content === "string") return content;
					if (Array.isArray(content)) {
						return content
							.filter((p): p is { type: "text"; text: string } => p.type === "text")
							.map((p) => p.text)
							.join("");
					}
					return "";
				});

			// Step prompts should appear in order
			expect(userMessages[1]).toContain("Step 1/2: Setup project: Setup project");
			expect(userMessages[2]).toContain("Step 2/2: Write feature: Write feature");

			// Each step prompt must include:
			// - Autonomous execution directive
			// - Check command
			const step1 = userMessages[1];
			expect(step1).toContain("Execute this step autonomously");
			expect(step1).toContain("Check command: make test");

			const step2 = userMessages[2];
			expect(step2).toContain("Execute this step autonomously");
			expect(step2).toContain("Check command: make test");

			// No user confirmation messages should appear between steps
			// (task mode is autonomous, unlike plan mode which asks Y/n)
			const allUserText = userMessages.join(" ");
			expect(allUserText).not.toContain("[Y/n]");
			expect(allUserText).not.toContain("Proceed");
		});

		it("generates summary after all steps complete", async () => {
			const { runtime, faux } = await createTaskRuntime();

			const summaryText = "All steps completed: created files, updated imports, tests pass.";
			faux.setResponses([
				fauxAssistantMessage(planResponse(["Do work"])),
				fauxAssistantMessage("work done"),
				fauxAssistantMessage(summaryText),
			]);

			await runTaskMode(runtime, {
				task: "Simple work",
				maxRetries: 0,
			});

			const userMessages = runtime.session.messages
				.filter((m) => m.role === "user")
				.map((m) => {
					const content = m.content;
					if (typeof content === "string") return content;
					if (Array.isArray(content)) {
						return content
							.filter((p): p is { type: "text"; text: string } => p.type === "text")
							.map((p) => p.text)
							.join("");
					}
					return "";
				});

			const assistantMessages = runtime.session.messages
				.filter((m) => m.role === "assistant")
				.map((m) => {
					const content = m.content;
					if (typeof content === "string") return content;
					if (Array.isArray(content)) {
						return content
							.filter((p): p is { type: "text"; text: string } => p.type === "text")
							.map((p) => p.text)
							.join("");
					}
					return "";
				});

			// Last user message should be the summary prompt
			const lastUserMsg = userMessages[userMessages.length - 1];
			expect(lastUserMsg).toContain("provide a summary");
			expect(lastUserMsg).toContain("what was accomplished");

			// Last assistant message should be the summary response
			const lastAssistantMsg = assistantMessages[assistantMessages.length - 1];
			expect(lastAssistantMsg).toBe(summaryText);

			// Summary must come after all step prompts
			const summaryIdx = userMessages.findIndex((m) => m.includes("summary"));
			const firstStepIdx = userMessages.findIndex((m) => m.includes("Step "));
			expect(summaryIdx).toBeGreaterThan(firstStepIdx);
		});

		it("fails step gracefully and continues to next step", async () => {
			const { runtime, faux } = await createTaskRuntime();

			// Step 2 fails, steps 1 and 3 succeed
			faux.setResponses([
				fauxAssistantMessage(planResponse(["Step 1", "Step 2", "Step 3"])),
				fauxAssistantMessage("Step 1 done."), // Step 1: success
				fauxAssistantMessage("Failed!", {
					stopReason: "error",
					errorMessage: "Something went wrong",
				}),
				fauxAssistantMessage("Step 3 done."), // Step 3: success
				fauxAssistantMessage("Partial summary."), // Summary
			]);

			const exitCode = await runTaskMode(runtime, {
				task: "Task with failure",
				maxRetries: 0,
			});

			// Should return 1 because a step failed
			expect(exitCode).toBe(1);

			// Should still have processed all 3 steps plus summary
			const userCount = runtime.session.messages.filter((m) => m.role === "user").length;
			expect(userCount).toBe(5); // task + 3 steps + summary
		});

		it("recovers on retry: step fails once then succeeds", async () => {
			const { runtime, faux } = await createTaskRuntime();

			// 2-step plan, step 1 fails on attempt 0 but succeeds on retry (attempt 1)
			// maxRetries=1 means 2 total attempts: 0 and 1
			//
			// Message consumption per failed attempt:
			//   1 from step prompt (error)
			//   1 from retry prompt (unchecked by bug)
			// Followed by: 1 from step prompt (success) on next attempt
			faux.setResponses([
				fauxAssistantMessage(planResponse(["Step 1", "Step 2"])),
				// Step 1, attempt 0: error
				fauxAssistantMessage("Failed!", {
					stopReason: "error",
					errorMessage: "Build failure",
				}),
				// Step 1, attempt 0: retry prompt (result unchecked by existing bug)
				fauxAssistantMessage("ignored retry response"),
				// Step 1, attempt 1: success
				fauxAssistantMessage("Step 1 done after fix."),
				// Step 2: success
				fauxAssistantMessage("Step 2 done."),
				// Summary
				fauxAssistantMessage("Complete after retry."),
			]);

			const exitCode = await runTaskMode(runtime, {
				task: "Task needing retry",
				maxRetries: 1,
			});

			// Should succeed because retry recovered
			expect(exitCode).toBe(0);

			// Step 1 consumed 3 prompts (step + retry + re-step), step 2 consumed 1, summary 1
			// Plus plan task = 1 task + 4 step prompts + 1 summary = 6 user messages
			const userCount = runtime.session.messages.filter((m) => m.role === "user").length;
			expect(userCount).toBe(6);
		});

		it("exhausts all retries then continues to next step", async () => {
			const { runtime, faux } = await createTaskRuntime();

			// 2-step plan, step 1 fails all 3 attempts (maxRetries=2)
			// attempt 0: error + retry prompt (2 responses)
			// attempt 1: error + retry prompt (2 responses)
			// attempt 2: error only (no retry, attempt == maxRetries) (1 response)
			// Then step 2 succeeds, then summary
			faux.setResponses([
				fauxAssistantMessage(planResponse(["Step 1", "Step 2"])),
				// Step 1, attempt 0
				fauxAssistantMessage("Failed 1", { stopReason: "error", errorMessage: "E1" }),
				fauxAssistantMessage("ignored 1"),
				// Step 1, attempt 1
				fauxAssistantMessage("Failed 2", { stopReason: "error", errorMessage: "E2" }),
				fauxAssistantMessage("ignored 2"),
				// Step 1, attempt 2 (last attempt, no retry prompt)
				fauxAssistantMessage("Failed 3", { stopReason: "error", errorMessage: "E3" }),
				// Step 2: success
				fauxAssistantMessage("Step 2 done."),
				// Summary
				fauxAssistantMessage("Partial after max retries."),
			]);

			const exitCode = await runTaskMode(runtime, {
				task: "Task exceeding retries",
				maxRetries: 2,
			});

			// Should return 1 because step 1 exhausted all retries
			expect(exitCode).toBe(1);

			// Step 1 consumed 5 prompts (error+retry+error+retry+error), step 2 1, summary 1
			// Plus plan task = 1 task + 6 step-related + 1 summary = 8 user messages
			const userCount = runtime.session.messages.filter((m) => m.role === "user").length;
			expect(userCount).toBe(8);
		});

		it("all steps fail still produces summary with exit code 1", async () => {
			const { runtime, faux } = await createTaskRuntime();

			// 3-step plan, all fail, maxRetries=0 (no retries)
			faux.setResponses([
				fauxAssistantMessage(planResponse(["A", "B", "C"])),
				fauxAssistantMessage("Fail A", { stopReason: "error", errorMessage: "E" }),
				fauxAssistantMessage("Fail B", { stopReason: "error", errorMessage: "E" }),
				fauxAssistantMessage("Fail C", { stopReason: "error", errorMessage: "E" }),
				fauxAssistantMessage("Summary despite failures."),
			]);

			const exitCode = await runTaskMode(runtime, {
				task: "All steps fail",
				maxRetries: 0,
			});

			expect(exitCode).toBe(1);

			// All 3 steps should have been attempted
			const stepPrompts = runtime.session.messages
				.filter((m) => m.role === "user")
				.filter((m) => {
					const content = m.content;
					if (typeof content === "string") return content.includes("Step ");
					if (Array.isArray(content)) {
						return content.some((p) => p.type === "text" && p.text.includes("Step "));
					}
					return false;
				});
			expect(stepPrompts).toHaveLength(3);

			// Summary should still be generated
			const hasSummary = runtime.session.messages
				.filter((m) => m.role === "user")
				.some((m) => {
					const content = m.content;
					if (typeof content === "string") return content.includes("summary");
					if (Array.isArray(content)) return content.some((p) => p.type === "text" && p.text.includes("summary"));
					return false;
				});
			expect(hasSummary).toBe(true);
		});

		it("handles plan response with only a single word step", async () => {
			const { runtime, faux } = await createTaskRuntime();

			faux.setResponses([
				fauxAssistantMessage(planResponse(["X"])),
				fauxAssistantMessage("done"),
				fauxAssistantMessage("OK"),
			]);

			const exitCode = await runTaskMode(runtime, {
				task: "Minimal",
				maxRetries: 0,
			});

			expect(exitCode).toBe(0);

			// The step prompt should reference the single-character step
			const stepPrompt = runtime.session.messages
				.filter((m) => m.role === "user")
				.map((m) => {
					if (typeof m.content === "string") return m.content;
					if (Array.isArray(m.content))
						return m.content
							.filter((p): p is { type: "text"; text: string } => p.type === "text")
							.map((p) => p.text)
							.join("");
					return "";
				})
				.find((t) => t.includes("Step 1/1"));
			expect(stepPrompt).toBeDefined();
			expect(stepPrompt).toContain("X: X");
		});

		it("handles plan with empty ## Plan section gracefully", async () => {
			const { runtime, faux } = await createTaskRuntime();

			// Plan section exists but has no steps
			faux.setResponses([fauxAssistantMessage("## Plan\n\n\n## Risks")]);

			const exitCode = await runTaskMode(runtime, {
				task: "Empty plan",
				maxRetries: 0,
			});

			expect(exitCode).toBe(1);
		});
	});
});
