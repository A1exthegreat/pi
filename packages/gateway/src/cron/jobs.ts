import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { CronExpressionParser } from "cron-parser";
import type { CronJob, DeliveryTarget } from "../types.ts";

// ── Storage paths ────────────────────────────────────────────────────────

function resolveJobsDir(dir: string): string {
	return dir.replace(/^~(?=$|\/)/, homedir());
}

function resolveJobsFile(dir: string): string {
	const d = resolveJobsDir(dir);
	mkdirSync(d, { recursive: true });
	return resolve(d, "jobs.json");
}

function resolveOutputDir(dir: string): string {
	const d = resolveJobsDir(dir);
	mkdirSync(d, { recursive: true });
	return d;
}

// ── Persisted job format (subset of CronJob with computed fields) ────────

interface PersistedJob {
	id: string;
	name: string;
	schedule: string;
	prompt: string;
	deliver: DeliveryTarget | "origin";
	skills: string[];
	paused: boolean;
	createdAt: number;
	lastRunAt?: number;
	nextRunAt?: number;
	lastError?: string;
}

// ── Job store ────────────────────────────────────────────────────────────

export class JobStore {
	private jobs: PersistedJob[] = [];
	private jobsFile: string;
	private outputDir: string;

	constructor(jobsDir: string, outputDir: string) {
		this.jobsFile = resolveJobsFile(jobsDir);
		this.outputDir = resolveOutputDir(outputDir);
	}

	// ── Persistence ────────────────────────────────────────────────────

	load(): void {
		if (!existsSync(this.jobsFile)) {
			this.jobs = [];
			return;
		}

		try {
			const raw = readFileSync(this.jobsFile, "utf-8");
			const data = JSON.parse(raw) as PersistedJob[];
			if (!Array.isArray(data)) {
				this.jobs = [];
				return;
			}
			this.jobs = data;
			// Recompute nextRunAt for jobs that might have missed it
			this.recomputeAllNextRuns();
		} catch {
			this.jobs = [];
		}
	}

	save(): void {
		const dir = dirname(this.jobsFile);
		mkdirSync(dir, { recursive: true });
		writeFileSync(this.jobsFile, JSON.stringify(this.jobs, null, 2), "utf-8");
	}

	// ── CRUD ───────────────────────────────────────────────────────────

	create(params: {
		name: string;
		schedule: string;
		prompt: string;
		deliver?: DeliveryTarget | "origin";
		skills?: string[];
	}): CronJob {
		// Validate cron expression
		this.validateSchedule(params.schedule);

		const now = Date.now();
		const nextRun = this.computeNextRun(params.schedule, now);

		const job: PersistedJob = {
			id: randomUUID(),
			name: params.name,
			schedule: params.schedule,
			prompt: params.prompt,
			deliver: params.deliver ?? "origin",
			skills: params.skills ?? [],
			paused: false,
			createdAt: now,
			nextRunAt: nextRun,
		};

		this.jobs.push(job);
		this.save();
		return this.toPublic(job);
	}

	update(
		id: string,
		patch: Partial<Pick<CronJob, "name" | "schedule" | "prompt" | "deliver" | "skills">>,
	): CronJob | null {
		const idx = this.jobs.findIndex((j) => j.id === id);
		if (idx === -1) return null;

		const job = this.jobs[idx];

		if (patch.name !== undefined) job.name = patch.name;
		if (patch.prompt !== undefined) job.prompt = patch.prompt;
		if (patch.deliver !== undefined) job.deliver = patch.deliver;
		if (patch.skills !== undefined) job.skills = patch.skills;

		if (patch.schedule !== undefined && patch.schedule !== job.schedule) {
			this.validateSchedule(patch.schedule);
			job.schedule = patch.schedule;
			job.nextRunAt = this.computeNextRun(job.schedule, Date.now());
		}

		this.save();
		return this.toPublic(job);
	}

	delete(id: string): boolean {
		const idx = this.jobs.findIndex((j) => j.id === id);
		if (idx === -1) return false;

		this.jobs.splice(idx, 1);
		this.save();
		return true;
	}

	pause(id: string): boolean {
		return this.setPaused(id, true);
	}

	resume(id: string): boolean {
		const job = this.setPaused(id, false);
		if (job) return true;

		// Recomputed next run
		const found = this.jobs.find((j) => j.id === id);
		if (found) {
			found.nextRunAt = this.computeNextRun(found.schedule, Date.now());
			this.save();
			return true;
		}
		return false;
	}

	private setPaused(id: string, paused: boolean): boolean {
		const job = this.jobs.find((j) => j.id === id);
		if (!job) return false;
		job.paused = paused;
		this.save();
		return true;
	}

	// ── Queries ────────────────────────────────────────────────────────

	get(id: string): CronJob | null {
		const job = this.jobs.find((j) => j.id === id);
		return job ? this.toPublic(job) : null;
	}

	list(): CronJob[] {
		return this.jobs.map((j) => this.toPublic(j));
	}

	getDue(now: number): CronJob[] {
		return this.jobs
			.filter((j) => !j.paused && j.nextRunAt !== undefined && j.nextRunAt <= now)
			.map((j) => this.toPublic(j));
	}

	// ── Execution tracking ─────────────────────────────────────────────

	markRun(id: string, success: boolean, error?: string): void {
		const job = this.jobs.find((j) => j.id === id);
		if (!job) return;

		const now = Date.now();
		job.lastRunAt = now;

		if (success) {
			job.lastError = undefined;
		} else {
			job.lastError = error;
		}

		job.nextRunAt = this.computeNextRun(job.schedule, now);
		this.save();
	}

	getOutputDir(jobId: string): string {
		const dir = resolve(this.outputDir, jobId);
		mkdirSync(dir, { recursive: true });
		return dir;
	}

	// ── Helpers ────────────────────────────────────────────────────────

	private validateSchedule(schedule: string): void {
		try {
			CronExpressionParser.parse(schedule);
		} catch (err) {
			throw new Error(`Invalid cron expression "${schedule}": ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	private computeNextRun(schedule: string, after: number): number {
		try {
			const interval = CronExpressionParser.parse(schedule, {
				currentDate: new Date(after),
				tz: "Asia/Shanghai",
			});
			return interval.next().getTime();
		} catch {
			// Return far future for unparseable schedules
			return Date.now() + 365 * 24 * 60 * 60 * 1000;
		}
	}

	private recomputeAllNextRuns(): void {
		const now = Date.now();
		for (const job of this.jobs) {
			if (job.nextRunAt === undefined || job.nextRunAt <= now) {
				job.nextRunAt = this.computeNextRun(job.schedule, job.lastRunAt ?? now);
			}
		}
	}

	private toPublic(job: PersistedJob): CronJob {
		return { ...job };
	}
}
