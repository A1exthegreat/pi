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
 *    - Add, remove, or edit numbered steps
 *    - Use special commands: #skip N, #add, #restart N
 * 4. Execute each step automatically with check-commit loop:
 *    a. Send step prompt to LLM
 *    b. Run check command after changes
 *    c. Retry on failure (up to configurable max)
 *    d. Auto-commit if check passes
 *    e. Continue to next step
 * 5. Show completion summary
 *
 * Configuration via settings.json:
 *   task.checkCommand: string   Check command (default: "npm run check")
 *   task.maxRetries: number     Max retries per step (default: 2)
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, TextContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// ============================================================================
// Plan Parsing with Special Commands
// ============================================================================

interface ParsedPlan {
	steps: string[];
	skipSteps?: number[];
	restartFrom?: number;
	customInstructions?: string;
}

/**
 * Parse plan steps from text, supporting:
 * - Numbered steps: "1. Step title" or "1. Step title - Description"
 * - Special commands in comments: #skip N, #restart N, #add, #instructions
 * - Markdown formatting: **bold** titles
 */
function parsePlanSteps(text: string): ParsedPlan {
	const steps: string[] = [];
	const skipSteps: number[] = [];
	let restartFrom: number | undefined;
	let customInstructions: string | undefined;

	// Strip bold markers before parsing — inline **bold** breaks the step regex
	const cleanText = text.replace(/\*\*/g, "");

	// Process special commands in comments
	const processLine = (line: string): string | null => {
		const trimmed = line.trim();

		// Handle comment lines
		if (trimmed.startsWith("#")) {
			const cmd = trimmed.slice(1).trim().toLowerCase();

			// #skip N - skip step N (convert to 0-indexed)
			const skipMatch = cmd.match(/^skip\s+(\d+)$/);
			if (skipMatch) {
				skipSteps.push(parseInt(skipMatch[1]!, 10) - 1);
				return null;
			}

			// #skip N-M - skip range of steps
			const skipRangeMatch = cmd.match(/^skip\s+(\d+)-(\d+)$/);
			if (skipRangeMatch) {
				const start = parseInt(skipRangeMatch[1]!, 10) - 1;
				const end = parseInt(skipRangeMatch[2]!, 10);
				for (let i = start; i < end; i++) {
					skipSteps.push(i);
				}
				return null;
			}

			// #restart N - restart from step N
			const restartMatch = cmd.match(/^restart\s+(\d+)$/);
			if (restartMatch) {
				restartFrom = parseInt(restartMatch[1]!, 10);
				return null;
			}

			// #add <description> - add new step
			const addMatch = cmd.match(/^add\s+(.+)/);
			if (addMatch) {
				return addMatch[1]!;
			}

			// #instructions <text> - custom execution instructions
			const instrMatch = cmd.match(/^instructions\s+(.+)/i);
			if (instrMatch) {
				customInstructions = instrMatch[1]!;
				return null;
			}

			// Regular comment, skip it
			return null;
		}

		return line;
	};

	// Split into lines and process
	const lines = cleanText.split("\n");
	let foundPlanSection = false;

	for (const line of lines) {
		const trimmed = line.trim();

		// Detect plan section start
		if (trimmed.match(/^##\s*Plan/i) || trimmed.match(/^Plan:\s*/i)) {
			foundPlanSection = true;
			continue;
		}

		// When we leave the Plan section, stop collecting steps
		if (trimmed.match(/^##\s/)) {
			foundPlanSection = false;
			continue;
		}

		// Skip empty lines and horizontal rules
		if (!trimmed || trimmed === "---") {
			continue;
		}

		// Process special commands or extract numbered steps
		const processed = processLine(line);
		if (processed === null) {
			continue;
		}

		// Try to match numbered step (no bold delimiters needed — already stripped)
		const stepRegex = /^(\d+)\.\s+(.+?)(?:\s*[-–—:]\s*(.+))?$/;
		const match = processed.match(stepRegex);
		if (match) {
			const title = (match[2] ?? "").trim();
			const description = (match[3] ?? "").trim();
			const stepText = description ? `${title}: ${description}` : title;
			if (title) {
				steps.push(stepText);
			}
		} else if (foundPlanSection) {
			// In plan section but not a numbered line — treat as step text
			const clean = trimmed.replace(/^[\d*.•-]+\s*/, "").trim();
			if (clean) {
				steps.push(clean);
			}
		}
	}

	// Fallback: parse from plan section if no steps found
	if (steps.length === 0) {
		const planSection = cleanText.match(/##\s*Plan\s*\n([\s\S]*?)(?=\n##|$)/i);
		if (planSection) {
			const planLines = planSection[1]
				.split("\n")
				.map((l) => l.trim())
				.filter((l) => l.length > 0 && !l.startsWith("#") && !l.startsWith("---"));

			for (const line of planLines) {
				const processed = processLine(line);
				if (processed === null) continue;

				const clean = processed.replace(/^[\d*.•-]+\s*/, "").trim();
				if (clean) {
					steps.push(clean);
				}
			}
		}
	}

	return { steps, skipSteps, restartFrom, customInstructions };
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
If the check fails, fix the issues and re-run the check. If it still fails after 3 attempts, report the error and move on.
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
	planText?: string;
	skipSteps?: number[];
	customInstructions?: string;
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
		checkCommand: "npm run check",
		maxRetries: 2,
		planText: undefined,
		skipSteps: undefined,
		customInstructions: undefined,
	};

	let generatePlanForTask = "";

	// Guards against re-entrant agent_end and rapid UI updates
	let processingAgentEnd = false;
	let persistTimer: ReturnType<typeof setTimeout> | undefined;
	let turnCount = 0;
	const MAX_TURNS_PER_STEP = 10;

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
			// Check if this step should be skipped
			if (state.skipSteps?.includes(i)) {
				return ctx.ui.theme.fg("muted", ctx.ui.theme.strikethrough(`  ${num}. ${step}`));
			}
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
		if (persistTimer) clearTimeout(persistTimer);
		persistTimer = setTimeout(() => {
			persistTimer = undefined;
			pi.appendEntry("task-mode-state", {
				running: state.running,
				task: state.task,
				steps: state.steps,
				currentStep: state.currentStep,
				retryCount: state.retryCount,
				checkCommand: state.checkCommand,
				maxRetries: state.maxRetries,
				planText: state.planText,
				skipSteps: state.skipSteps,
				customInstructions: state.customInstructions,
			});
		}, 300);
	}

	function stopTask(ctx: ExtensionContext, reason: string): void {
		state.running = false;
		state.task = "";
		state.steps = [];
		state.currentStep = 0;
		state.retryCount = 0;
		state.planText = undefined;
		state.skipSteps = undefined;
		state.customInstructions = undefined;
		ctx.ui.setStatus("task-mode", undefined);
		ctx.ui.setWidget("task-progress", undefined);
		// Flush final cleared state immediately
		if (persistTimer) clearTimeout(persistTimer);
		persistTimer = undefined;
		pi.appendEntry("task-mode-state", {
			running: false,
			task: "",
			steps: [],
			currentStep: 0,
			retryCount: 0,
			checkCommand: "",
			maxRetries: 0,
			planText: undefined,
			skipSteps: undefined,
			customInstructions: undefined,
		});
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
			state.checkCommand = ctx.settings.task?.checkCommand ?? "npm run check";
			state.maxRetries = ctx.settings.task?.maxRetries ?? 2;
			state.planText = undefined;
			state.skipSteps = undefined;
			state.customInstructions = undefined;
			turnCount = 0;
			persistState();
			updateStatus(ctx);

			// Generate plan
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
	// turn_end: Count turns per step, abort if excessive (prevents tool loops)
	// =========================================================================

	pi.on("turn_end", (_event, ctx) => {
		if (!state.running) return;
		turnCount++;
		// Planning phase: abort early to prevent tool loops before editor opens
		const limit = state.currentStep === 0 ? 3 : MAX_TURNS_PER_STEP;
		if (turnCount > limit) {
			const label = state.currentStep === 0 ? "planning" : `step ${state.currentStep}`;
			ctx.ui.notify(`${label}: exceeded ${limit} turns, aborting`, "warning");
			ctx.abort();
		}
	});

	// =========================================================================
	// agent_end: Parse plan and start execution
	// =========================================================================

	pi.on("agent_end", async (event, ctx) => {
		if (!state.running) return;
		if (processingAgentEnd) return;
		processingAgentEnd = true;
		try {
			// Phase 1: After plan generation, show plan editor
			if (generatePlanForTask && state.steps.length === 0) {
				const lastAssistant = [...event.messages].reverse().find(isAssistantMessage);
				if (!lastAssistant) {
					pi.sendMessage(
						{
							customType: "task-error",
							content: "Planning was interrupted — no plan received from the model. Please try again.",
							display: true,
						},
						{ triggerTurn: false },
					);
					stopTask(ctx, "failed: no plan response");
					return;
				}

				const text = getTextContent(lastAssistant);
				const parsed = parsePlanSteps(text);
				state.steps = parsed.steps;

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

				// Store original steps for diff comparison
				const originalSteps = [...state.steps];

				// Store raw plan text for editing
				state.planText = text;

				// Format plan for editor with special commands
				const planForEditor = state.steps.map((s, i) => `${i + 1}. ${s}`).join("\n");
				const header = `# Task: ${state.task}
#
# Edit the plan below. You can:
#   - Add new steps by inserting numbered lines
#   - Remove steps by deleting lines
#   - Modify steps by editing their text
#   - Use special commands (see below)
#
# Special commands (add as comment lines starting with #):
#   #add <description>    - Add a new step
#   #skip 3               - Skip step 3 during execution
#   #skip 2-4             - Skip steps 2 through 4
#   #restart 3            - Start execution from step 3
#   #instructions <text>  - Custom instructions for execution
#
# Press Enter to execute, or Escape to cancel.
#
## Plan
`;

				const editedPlan = await ctx.ui.editor(`${header}${planForEditor}`);

				// User cancelled
				if (editedPlan === undefined) {
					stopTask(ctx, "cancelled");
					return;
				}

				// Parse the edited plan
				const editedParsed = parsePlanSteps(editedPlan);

				if (editedParsed.steps.length === 0) {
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

				// Apply edited steps and special commands
				state.steps = editedParsed.steps;
				state.planText = editedPlan;
				state.skipSteps = editedParsed.skipSteps?.length ? editedParsed.skipSteps : undefined;
				state.customInstructions = editedParsed.customInstructions;

				// Compute diff between original and edited plans for preview
				const added: string[] = [];
				const removed: string[] = [];
				const modified: { from: string; to: string }[] = [];

				// Check for removed and modified steps
				for (let i = 0; i < originalSteps.length; i++) {
					const orig = originalSteps[i]!;
					if (editedParsed.steps[i] === undefined) {
						removed.push(orig);
					} else if (editedParsed.steps[i] !== orig) {
						modified.push({ from: orig, to: editedParsed.steps[i]! });
					}
				}

				// Check for added steps
				for (let i = originalSteps.length; i < editedParsed.steps.length; i++) {
					added.push(editedParsed.steps[i]!);
				}

				// Build preview message
				let previewText = `**Plan Changes Preview**\n\n`;
				if (added.length > 0) {
					previewText += `**Added (${added.length}):**\n`;
					for (const step of added) {
						previewText += `- ${step}\n`;
					}
					previewText += `\n`;
				}
				if (removed.length > 0) {
					previewText += `**Removed (${removed.length}):**\n`;
					for (const step of removed) {
						previewText += `- ~~${step}~~\n`;
					}
					previewText += `\n`;
				}
				if (modified.length > 0) {
					previewText += `**Modified (${modified.length}):**\n`;
					for (const { from, to } of modified) {
						previewText += `- ~~${from}~~\n  → ${to}\n`;
					}
					previewText += `\n`;
				}
				if (editedParsed.skipSteps?.length) {
					previewText += `**Skip:** steps ${editedParsed.skipSteps.map((i) => i + 1).join(", ")}\n`;
				}
				if (editedParsed.restartFrom) {
					previewText += `**Start from:** step ${editedParsed.restartFrom}\n`;
				}
				if (editedParsed.customInstructions) {
					previewText += `**Instructions:** ${editedParsed.customInstructions}\n`;
				}

				const totalSteps = editedParsed.steps.length - (editedParsed.skipSteps?.length ?? 0);
				previewText += `\n**Total:** ${totalSteps} step${totalSteps !== 1 ? "s" : ""} to execute`;

				pi.sendMessage(
					{
						customType: "task-plan-preview",
						content: previewText,
						display: true,
					},
					{ triggerTurn: false },
				);

				ctx.ui.notify(`Plan: ${state.steps.length} steps`, "info");

				// Determine starting step
				const startStep = editedParsed.restartFrom ?? 1;
				state.currentStep = startStep;

				// Skip any steps that should be skipped before the start
				if (state.skipSteps) {
					while (state.currentStep <= state.steps.length && state.skipSteps.includes(state.currentStep - 1)) {
						state.currentStep++;
					}
				}

				persistState();
				updateStatus(ctx);

				// Check if all non-skipped steps are to be skipped
				if (state.currentStep > state.steps.length) {
					pi.sendMessage(
						{
							customType: "task-error",
							content: "All steps are marked to be skipped. Task cannot proceed.",
							display: true,
						},
						{ triggerTurn: false },
					);
					stopTask(ctx, "cancelled: all steps skipped");
					return;
				}

				// Send first step
				generatePlanForTask = "";
				turnCount = 0;
				const step = state.steps[state.currentStep - 1];
				let stepPrompt = `Step ${state.currentStep}/${state.steps.length}: ${step}\n\n${TASK_EXECUTE_PROMPT}`;
				if (state.customInstructions) {
					stepPrompt += `\n\nAdditional instructions: ${state.customInstructions}`;
				}
				stepPrompt += `\n\nCheck command: ${state.checkCommand}`;

				pi.sendUserMessage(stepPrompt, { deliverAs: "followUp" });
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
						turnCount = 0;
						const step = state.steps[state.currentStep - 1];
						pi.sendUserMessage(
							`The previous attempt failed. Retry ${state.retryCount}/${state.maxRetries}.\n\nStep ${state.currentStep}/${state.steps.length}: ${step}\n\n${TASK_EXECUTE_PROMPT}\n\nCheck command: ${state.checkCommand}`,
							{ deliverAs: "followUp" },
						);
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

				// Skip any steps that should be skipped
				while (state.currentStep <= state.steps.length && state.skipSteps?.includes(state.currentStep - 1)) {
					ctx.ui.notify(`Skipping step ${state.currentStep}: ${state.steps[state.currentStep - 1]}`, "info");
					state.currentStep++;
				}

				persistState();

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

				updateStatus(ctx);

				// Send next step
				turnCount = 0;
				const nextStep = state.steps[state.currentStep - 1];
				let stepPrompt = `Step ${state.currentStep}/${state.steps.length}: ${nextStep}\n\n${TASK_EXECUTE_PROMPT}`;
				if (state.customInstructions) {
					stepPrompt += `\n\nAdditional instructions: ${state.customInstructions}`;
				}
				stepPrompt += `\n\nCheck command: ${state.checkCommand}`;

				pi.sendUserMessage(stepPrompt, { deliverAs: "followUp" });
			}
		} finally {
			processingAgentEnd = false;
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
