/**
 * Task Mode Extension
 *
 * Autonomous task execution with plan generation, step tracking,
 * auto-commits, and progress display.
 *
 * Usage:
 *   /task implement a new feature with tests
 *   /task refactor the auth module to use interfaces
 *   /task-abort         # Abort current task execution
 *
 * Workflow:
 * 1. Generate a step-by-step plan from the task description
 * 2. Parse plan steps (auto-detected from numbered steps)
 * 3. Show plan in editor - user can modify steps before execution
 * 4. Execute each step automatically with check-commit loop:
 *    a. Send step prompt to LLM
 *    b. Run check command after changes
 *    c. Retry on failure (up to configurable max)
 *    d. Auto-commit if check passes
 *    e. Continue to next step
 * 5. Show completion summary
 *
 * Configuration via environment variables:
 *   PI_TASK_CHECK_CMD=command   Check command (default: "npm run check")
 *   PI_TASK_MAX_RETRIES=n       Max retries per step (default: 2)
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, TextContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// ============================================================================
// Configuration
// ============================================================================

const DEFAULT_CHECK_CMD = process.env.PI_TASK_CHECK_CMD ?? "npm run check";
const DEFAULT_MAX_RETRIES = Number(process.env.PI_TASK_MAX_RETRIES) || 2;

// ============================================================================
// Plan Parsing (replicated from core plan-mode.ts)
// ============================================================================

function parsePlanSteps(text: string): string[] {
	const steps: string[] = [];
	const stepRegex = /^\d+\.\s+(?:\*\*)?([^*\n]+)(?:\*\*)?(?:\s*[-–—]\s*(.+))?$/gm;
	let match = stepRegex.exec(text);
	while (match !== null) {
		const title = (match[1] ?? "").trim();
		const description = (match[2] ?? "").trim();
		const stepText = description ? `${title}: ${description}` : title;
		if (title) steps.push(stepText);
		match = stepRegex.exec(text);
	}

	if (steps.length === 0) {
		const planSection = text.match(/##\s*Plan\s*\n([\s\S]*?)(?=\n##|$)/);
		if (planSection) {
			const lines = planSection[1]
				.split("\n")
				.map((l) => l.trim())
				.filter((l) => l.length > 0 && !l.startsWith("#") && !l.startsWith("---"));
			for (const line of lines) {
				const clean = line.replace(/^[\d*.•-]+\s*/, "").trim();
				if (clean) steps.push(clean);
			}
		}
	}

	return steps;
}

// ============================================================================
// Type guards
// ============================================================================

function isAssistantMessage(m: AgentMessage): m is AssistantMessage {
	return m.role === "assistant" && Array.isArray(m.content);
}

function getTextContent(message: AssistantMessage): string {
	return message.content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

// ============================================================================
// System Prompts
// ============================================================================

const TASK_PLAN_PROMPT = `You are a planning assistant. Create a clear, step-by-step implementation plan.

Analyze the request and produce a numbered list of steps. Each step should be:
- Concrete and actionable (e.g., "Create file X with Y interface", "Refactor Z")
- Ordered logically (dependencies first)
- Sized so each step can be implemented in a single agent turn

Format your response as:

## Plan

1. **Step title** - Description
2. **Step title** - Description
...

## Risks
- Risk 1
- Risk 2

Do NOT execute the plan. Only describe the steps.`;

const TASK_EXECUTE_PROMPT = `Execute this step autonomously. After making changes, run the check command to verify correctness.
If the check passes, stage all changes and commit with a descriptive message.
If the check fails, fix the issues and re-run the check until it passes.
Do NOT ask for confirmation. Just proceed and report what you did.`;

// ============================================================================
// State
// ============================================================================

interface TaskState {
	running: boolean;
	task: string;
	steps: string[];
	currentStep: number;
	retryCount: number;
	checkCommand: string;
	maxRetries: number;
	planText?: string; // Raw plan text for editing
}

// ============================================================================
// Extension
// ============================================================================

export default function taskModeExtension(pi: ExtensionAPI) {
	const state: TaskState = {
		running: false,
		task: "",
		steps: [],
		currentStep: 0,
		retryCount: 0,
		checkCommand: DEFAULT_CHECK_CMD,
		maxRetries: DEFAULT_MAX_RETRIES,
		planText: undefined,
	};

	let generatePlanForTask = "";

	// =========================================================================
	// UI Helpers
	// =========================================================================

	function updateStatus(ctx: ExtensionContext): void {
		if (!state.running || state.steps.length === 0) {
			ctx.ui.setStatus("task-mode", undefined);
			ctx.ui.setWidget("task-progress", undefined);
			return;
		}

		const completed = state.currentStep - 1;
		const total = state.steps.length;
		ctx.ui.setStatus("task-mode", ctx.ui.theme.fg("accent", `📋 task ${completed}/${total}`));

		const lines = state.steps.map((step, i) => {
			const num = i + 1;
			if (num < state.currentStep) {
				return (
					ctx.ui.theme.fg("success", "✓ ") +
					ctx.ui.theme.fg("muted", ctx.ui.theme.strikethrough(`${num}. ${step}`))
				);
			}
			if (num === state.currentStep) {
				return ctx.ui.theme.fg("accent", `▶ ${num}. ${step}`);
			}
			return ctx.ui.theme.fg("dim", `  ${num}. ${step}`);
		});
		ctx.ui.setWidget("task-progress", lines);
	}

	function persistState(): void {
		pi.appendEntry("task-mode-state", {
			running: state.running,
			task: state.task,
			steps: state.steps,
			currentStep: state.currentStep,
			retryCount: state.retryCount,
			checkCommand: state.checkCommand,
			maxRetries: state.maxRetries,
			planText: state.planText,
		});
	}

	function stopTask(ctx: ExtensionContext, reason: string): void {
		state.running = false;
		state.task = "";
		state.steps = [];
		state.currentStep = 0;
		state.retryCount = 0;
		state.planText = undefined;
		ctx.ui.setStatus("task-mode", undefined);
		ctx.ui.setWidget("task-progress", undefined);
		persistState();
		ctx.ui.notify(`Task ${reason}`, "info");
	}

	// =========================================================================
	// Commands
	// =========================================================================

	pi.registerCommand("task", {
		description: "Autonomous task execution with plan generation",
		getArgumentCompletions: (_prefix: string) => {
			return [];
		},
		handler: async (args, ctx) => {
			if (!args.trim()) {
				ctx.ui.notify("Usage: /task <description of what to do>", "error");
				return;
			}

			if (state.running) {
				ctx.ui.notify("A task is already running. Use /task-abort first.", "warning");
				return;
			}

			await ctx.waitForIdle();

			state.running = true;
			state.task = args.trim();
			state.steps = [];
			state.currentStep = 0;
			state.retryCount = 0;
			state.checkCommand = DEFAULT_CHECK_CMD;
			state.maxRetries = DEFAULT_MAX_RETRIES;
			persistState();
			updateStatus(ctx);

			// Phase 1: Generate plan
			generatePlanForTask = state.task;
			pi.sendUserMessage(`${TASK_PLAN_PROMPT}\n\nTask: ${state.task}\n\nCreate a plan with numbered steps.`, {
				deliverAs: "followUp",
			});
		},
	});

	pi.registerCommand("task-abort", {
		description: "Abort the current task execution",
		handler: async (_args, ctx) => {
			if (!state.running) {
				ctx.ui.notify("No task is running.", "info");
				return;
			}
			stopTask(ctx, "aborted");
		},
	});

	// =========================================================================
	// agent_end: Parse plan and start execution
	// =========================================================================

	pi.on("agent_end", async (event, ctx) => {
		if (!state.running) return;

		// Phase 1: After plan generation, show plan editor
		if (generatePlanForTask && state.steps.length === 0) {
			const lastAssistant = [...event.messages].reverse().find(isAssistantMessage);
			if (!lastAssistant) return;

			const text = getTextContent(lastAssistant);
			state.steps = parsePlanSteps(text);

			if (state.steps.length === 0) {
				pi.sendMessage(
					{
						customType: "task-error",
						content: "Could not parse plan steps. Please create a plan with numbered steps.",
						display: true,
					},
					{ triggerTurn: false },
				);
				stopTask(ctx, "failed: no plan steps parsed");
				return;
			}

			// Store raw plan text for editing
			state.planText = text;

			// Format plan for editor (show steps in edit-friendly format)
			const planForEditor = state.steps.map((s, i) => `${i + 1}. ${s}`).join("\n");
			const header = `Task: ${state.task}\n\nEdit the plan below. You can:\n- Add, remove, or modify steps\n- Then press Enter to execute, or Escape to cancel\n\n## Plan\n`;

			const editedPlan = await ctx.ui.editor(`${header}${planForEditor}`);

			// User cancelled (pressed Escape)
			if (editedPlan === undefined) {
				stopTask(ctx, "cancelled");
				return;
			}

			// Parse the edited plan
			const editedSteps = parsePlanSteps(editedPlan);

			if (editedSteps.length === 0) {
				pi.sendMessage(
					{
						customType: "task-error",
						content: "Could not parse any steps from your edited plan. Please use numbered steps.",
						display: true,
					},
					{ triggerTurn: false },
				);
				stopTask(ctx, "failed: no plan steps after edit");
				return;
			}

			// Apply edited steps
			state.steps = editedSteps;
			state.planText = editedPlan;
			persistState();
			updateStatus(ctx);
			ctx.ui.notify(`Plan updated: ${state.steps.length} steps`, "info");

			// Start execution
			generatePlanForTask = "";
			state.currentStep = 1;
			persistState();
			updateStatus(ctx);

			// Send first step
			const step = state.steps[0];
			pi.sendUserMessage(
				`Step 1/${state.steps.length}: ${step}\n\n${TASK_EXECUTE_PROMPT}\n\nCheck command: ${state.checkCommand}`,
				{ deliverAs: "followUp" },
			);
			return;
		}

		// Phase 2: After step execution
		if (state.currentStep > 0 && state.currentStep <= state.steps.length) {
			const lastMsg = event.messages[event.messages.length - 1];
			const stepFailed =
				lastMsg &&
				lastMsg.role === "assistant" &&
				"stopReason" in lastMsg &&
				(lastMsg.stopReason === "error" || lastMsg.stopReason === "aborted");

			if (stepFailed) {
				state.retryCount++;
				if (state.retryCount <= state.maxRetries) {
					// Retry the current step
					const step = state.steps[state.currentStep - 1];
					pi.sendUserMessage(
						`The previous attempt failed. Retry ${state.retryCount}/${state.maxRetries}.\n\nStep ${state.currentStep}/${state.steps.length}: ${step}\n\n${TASK_EXECUTE_PROMPT}\n\nCheck command: ${state.checkCommand}`,
						{ deliverAs: "followUp" },
					);
					persistState();
					return;
				}

				// Max retries exceeded
				pi.sendMessage(
					{
						customType: "task-step-failed",
						content: `Step ${state.currentStep} failed after ${state.maxRetries + 1} attempts. Skipping...`,
						display: true,
					},
					{ triggerTurn: false },
				);
			} else {
				// Auto-commit after successful step
				const { code } = await pi.exec("git", ["rev-parse", "--git-dir"]);
				if (code === 0) {
					const { stdout: status } = await pi.exec("git", ["status", "--porcelain"]);
					if (status.trim().length > 0) {
						await pi.exec("git", ["add", "-A"]);
						const step = state.steps[state.currentStep - 1];
						const commitMsg = `feat: ${step.slice(0, 60)}${step.length > 60 ? "..." : ""}`;
						await pi.exec("git", ["commit", "-m", commitMsg]);
						ctx.ui.notify(`Committed: step ${state.currentStep}`, "info");
					}
				}
			}

			state.retryCount = 0;
			state.currentStep++;
			persistState();
			updateStatus(ctx);

			// Check if all steps complete
			if (state.currentStep > state.steps.length) {
				// All done
				const completedList = state.steps.map((s, i) => `  ✓ ${i + 1}. ${s}`).join("\n");
				pi.sendMessage(
					{
						customType: "task-complete",
						content: `**Task Complete!** ✓\n\n${completedList}`,
						display: true,
					},
					{ triggerTurn: false },
				);

				// Generate summary
				pi.sendUserMessage("Please provide a summary of what was accomplished in this task.", {
					deliverAs: "followUp",
				});

				stopTask(ctx, "complete");
				return;
			}

			// Send next step
			const nextStep = state.steps[state.currentStep - 1];
			pi.sendUserMessage(
				`Step ${state.currentStep}/${state.steps.length}: ${nextStep}\n\n${TASK_EXECUTE_PROMPT}\n\nCheck command: ${state.checkCommand}`,
				{ deliverAs: "followUp" },
			);
		}
	});

	// =========================================================================
	// Session Start: Restore state
	// =========================================================================

	pi.on("session_start", async (_event, ctx) => {
		const entries = ctx.sessionManager.getEntries();
		const taskEntry = entries
			.filter(
				(e: { type: string; customType?: string }) => e.type === "custom" && e.customType === "task-mode-state",
			)
			.pop() as { data?: TaskState } | undefined;

		if (taskEntry?.data?.running) {
			// Restore is incomplete — reset to avoid stale state
			state.running = false;
			state.steps = [];
			state.currentStep = 0;
			persistState();
		}

		updateStatus(ctx);
	});

	// =========================================================================
	// Session Tree: Update UI after navigation
	// =========================================================================

	pi.on("session_tree", async (_event, ctx) => {
		updateStatus(ctx);
	});
}
