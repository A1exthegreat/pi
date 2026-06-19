import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { AgentSessionHandle } from "../agent-session.ts";
import type { DeliveryRouter } from "../delivery.ts";
import type { CronConfig, CronJob } from "../types.ts";
import type { JobStore } from "./jobs.ts";

// ── Scheduler ────────────────────────────────────────────────────────────

export class CronScheduler {
	private store: JobStore;
	private agent: AgentSessionHandle;
	private router: DeliveryRouter;
	private config: CronConfig;
	private timer: ReturnType<typeof setInterval> | null = null;
	private running = false;
	private tickInProgress = false;
	private activeJobs = new Set<string>();

	constructor(store: JobStore, agent: AgentSessionHandle, router: DeliveryRouter, config: CronConfig) {
		this.store = store;
		this.agent = agent;
		this.router = router;
		this.config = config;
	}

	// ── Lifecycle ──────────────────────────────────────────────────────

	start(): void {
		if (this.running) return;
		this.running = true;

		this.store.load();

		const intervalMs = this.config.tickIntervalMs ?? 60000;
		this.timer = setInterval(() => {
			this.tick().catch((err) => {
				// Log tick errors but don't crash the scheduler
			});
		}, intervalMs);

		// Run first tick immediately
		setTimeout(() => this.tick(), 1000);
	}

	stop(): void {
		this.running = false;
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}

	// ── Tick ───────────────────────────────────────────────────────────

	/**
	 * Check for due jobs and execute them.
	 *
	 * Thread safety: only one tick() runs at a time via tickInProgress flag.
	 * Max concurrency of simultaneous running jobs is limited by this.config.maxConcurrency.
	 * If the agent is busy when a job is due, the job is skipped (steer-based injection
	 * would require active agent, which cron jobs won't have).
	 */
	async tick(): Promise<void> {
		if (this.tickInProgress || !this.running) return;
		this.tickInProgress = true;

		try {
			const now = Date.now();
			const dueJobs = this.store.getDue(now);

			if (dueJobs.length === 0) {
				return;
			}

			const maxConcurrency = this.config.maxConcurrency ?? 1;

			for (const job of dueJobs) {
				// Respect concurrency limit
				if (this.activeJobs.size >= maxConcurrency) break;

				// Skip if agent is busy (cron jobs queue behind user messages)
				if (this.agent.isBusy()) continue;

				// Mark active and run
				this.activeJobs.add(job.id);
				this.executeJob(job).finally(() => {
					this.activeJobs.delete(job.id);
				});
			}
		} finally {
			this.tickInProgress = false;
		}
	}

	// ── Job execution ──────────────────────────────────────────────────

	private async executeJob(job: CronJob): Promise<void> {
		const startTime = Date.now();
		let output: string | null = null;
		let error: string | undefined;

		try {
			// Build the cron output handler: capture all text and save to file
			const textParts: string[] = [];

			const unsubscribe = this.agent.onOutput((event) => {
				switch (event.type) {
					case "text_delta":
						textParts.push(event.delta);
						break;
					case "turn_end":
						// Output captured above via deltas
						break;
				}
			});

			// Run the job prompt
			await this.agent.prompt(job.prompt);
			await this.agent.waitForIdle();

			unsubscribe();
			output = textParts.join("");

			// Save output to file
			this.saveJobOutput(job, output);

			// Deliver via router if configured
			if (job.deliver !== "origin" || this.config.homeChannel) {
				const deliverText = output || "(no output)";
				await this.router.route(deliverText, job.deliver);
			}

			this.store.markRun(job.id, true);
		} catch (err) {
			error = err instanceof Error ? err.message : String(err);
			this.store.markRun(job.id, false, error);

			// Notify home channel on error
			if (this.config.homeChannel) {
				await this.router.route(summarizeJobFailure(job, error), {
					platform: this.config.homeChannel.platform,
					target: this.config.homeChannel.target,
				});
			}
		}
	}

	private saveJobOutput(job: CronJob, text: string): void {
		try {
			const dir = this.store.getOutputDir(job.id);
			const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
			const file = resolve(dir, `${timestamp}.md`);
			writeFileSync(file, text, "utf-8");
		} catch {
			// Best effort
		}
	}

	// ── Public API ─────────────────────────────────────────────────────

	createJob(params: {
		name: string;
		schedule: string;
		prompt: string;
		deliver?: "origin" | { platform: string; target: string };
		skills?: string[];
	}): CronJob {
		return this.store.create(params);
	}

	deleteJob(id: string): boolean {
		return this.store.delete(id);
	}

	pauseJob(id: string): boolean {
		return this.store.pause(id);
	}

	resumeJob(id: string): boolean {
		return this.store.resume(id);
	}

	listJobs(): CronJob[] {
		return this.store.list();
	}

	getJob(id: string): CronJob | null {
		return this.store.get(id);
	}
}

// ── Error formatting ────────────────────────────────────────────────────

function summarizeJobFailure(job: CronJob, error: string): string {
	const name = job.name || job.id;
	const lower = error.toLowerCase();

	if (lower.includes("429") || lower.includes("rate limit") || lower.includes("usage limit")) {
		return `⚠️ Cron "${name}" failed: provider rate/usage limit. Full details saved in cron output.`;
	}
	if (lower.includes("timeout") || lower.includes("timed out")) {
		return `⚠️ Cron "${name}" failed: provider timeout. Full details saved in cron output.`;
	}

	// Truncate long errors
	const short = error.length > 200 ? error.slice(0, 200) + "..." : error;
	return `⚠️ Cron "${name}" failed: ${short}`;
}
