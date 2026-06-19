#!/usr/bin/env node

/**
 * Pi Gateway CLI entry point.
 *
 * Usage:
 *   pi-gateway --config gateway.json
 *   pi-gateway --config gateway.json --cron-run <job-id>
 */

import { homedir } from "node:os";
import { resolve } from "node:path";
import { createAgentSessionHandle } from "./agent-session.ts";
import { loadGatewayConfig } from "./config.ts";
import { JobStore } from "./cron/jobs.ts";
import { DeliveryRouter } from "./delivery.ts";
import { GatewayRunner } from "./runner.ts";

// ── Argument parsing ────────────────────────────────────────────────────

interface ParsedArgs {
	config?: string;
	provider?: string;
	model?: string;
	apiKey?: string;
	noCron?: boolean;
	cronRun?: string;
	help?: boolean;
}

function parseArgs(argv: string[]): ParsedArgs {
	const args: ParsedArgs = {};
	const positional: string[] = [];

	for (let i = 2; i < argv.length; i++) {
		const arg = argv[i];
		switch (arg) {
			case "--config":
			case "-c":
				args.config = argv[++i];
				break;
			case "--provider":
				args.provider = argv[++i];
				break;
			case "--model":
			case "-m":
				args.model = argv[++i];
				break;
			case "--api-key":
				args.apiKey = argv[++i];
				break;
			case "--no-cron":
				args.noCron = true;
				break;
			case "--cron-run":
				args.cronRun = argv[++i];
				break;
			case "--help":
			case "-h":
				args.help = true;
				break;
			default:
				if (!arg.startsWith("-")) {
					positional.push(arg);
				}
				break;
		}
	}

	// First positional argument is config path if not explicitly set
	if (!args.config && positional.length > 0) {
		args.config = positional[0];
	}

	return args;
}

function printHelp(): void {
	process.stderr.write(`
Pi Gateway - Multi-platform messaging gateway

Usage:
  pi-gateway [options] [config.json]

Options:
  --config, -c <path>   Path to gateway config JSON (default: ~/.pi/agent/gateway/config.json)
  --provider <name>     Override LLM provider
  --model, -m <id>      Override model ID
  --api-key <key>       Override API key
  --no-cron             Disable cron scheduler
  --cron-run <job-id>   Run a single cron job and exit (no gateway)
  --help, -h            Show this help

Config file structure:
  {
    "cron": { "enabled": true, "jobsDir": "~/.pi/agent/gateway/cron/jobs", ... },
    "platforms": {
      "feishu": {
        "appId": "...",
        "appSecret": "...",
        "domain": "feishu",
        "connectionMode": "websocket",
        "allowedUsers": []
      }
    },
    "model": { "provider": "anthropic", "model": "claude-sonnet-4-5" },
    "apiKey": "$ANTHROPIC_API_KEY"
  }

Environment:
  Gateway config supports $ENV_VAR expansion for secrets.
`);
}

// ── Main ─────────────────────────────────────────────────────────────────

async function main(argv: string[]): Promise<void> {
	const args = parseArgs(argv);

	if (args.help) {
		printHelp();
		process.exit(0);
	}

	const configPath = args.config ?? resolve(homedir(), ".pi", "agent", "gateway", "config.json");

	// ── Single cron job execution mode ────────────────────────────────

	if (args.cronRun) {
		await runSingleCronJob(configPath, args.cronRun, args);
		return;
	}

	// ── Gateway runner mode ───────────────────────────────────────────

	const runner = new GatewayRunner(configPath);

	// Signal handling
	const shutdown = async (signal: string) => {
		process.stderr.write(`\nReceived ${signal}, shutting down...\n`);
		await runner.stop();
		process.exit(0);
	};

	process.on("SIGINT", () => shutdown("SIGINT"));
	process.on("SIGTERM", () => shutdown("SIGTERM"));

	await runner.start();

	// Keep process alive
	await new Promise<void>(() => {
		// Resolved by signal handler → process.exit
	});
}

// ── Single cron job runner ──────────────────────────────────────────────

async function runSingleCronJob(configPath: string, jobId: string, args: ParsedArgs): Promise<void> {
	const config = loadGatewayConfig(resolve(configPath));

	if (args.noCron !== undefined) config.cron.enabled = !args.noCron;
	if (args.provider) {
		config.model ??= {};
		config.model.provider = args.provider;
	}
	if (args.model) {
		config.model ??= {};
		config.model.model = args.model;
	}
	if (args.apiKey) config.apiKey = args.apiKey;

	// Load jobs
	const jobsDir = config.cron.jobsDir.replace(/^~(?=$|\/)/, homedir());
	const outputDir = config.cron.outputDir.replace(/^~(?=$|\/)/, homedir());
	const store = new JobStore(jobsDir, outputDir);
	store.load();

	const job = store.get(jobId);
	if (!job) {
		process.stderr.write(`Job not found: ${jobId}\n`);
		process.exit(1);
	}

	// Create agent
	const agent = await createAgentSessionHandle(config);
	const router = new DeliveryRouter();

	let output = "";
	const unsubscribe = agent.onOutput((event) => {
		switch (event.type) {
			case "text_delta":
				process.stdout.write(event.delta);
				output += event.delta;
				break;
			case "tool_start":
				process.stderr.write(`\n[Running: ${event.toolName}]\n`);
				break;
			case "tool_end":
				process.stderr.write(`[Done: ${event.toolName}]\n`);
				break;
			case "error":
				process.stderr.write(`\n[Error: ${event.message}]\n`);
				break;
		}
	});

	try {
		await agent.prompt(job.prompt);
		await agent.waitForIdle();

		// Save output
		const dir = store.getOutputDir(job.id);
		const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
		const { writeFileSync } = await import("node:fs");
		writeFileSync(resolve(dir, `${timestamp}.md`), output, "utf-8");

		store.markRun(job.id, true);
		process.stderr.write(`\nJob completed. Output saved to ${dir}\n`);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		store.markRun(job.id, false, message);
		process.stderr.write(`\nJob failed: ${message}\n`);
		process.exitCode = 1;
	} finally {
		unsubscribe();
		await agent.dispose();
	}
}

// ── Entry point ─────────────────────────────────────────────────────────

main(process.argv).catch((err) => {
	process.stderr.write(`Gateway fatal error: ${err instanceof Error ? err.message : String(err)}\n`);
	process.exit(1);
});
