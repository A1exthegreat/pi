import { homedir } from "node:os";
import { resolve } from "node:path";
import { createAgentSessionHandle } from "./agent-session.ts";
import { loadGatewayConfig } from "./config.ts";
import { JobStore } from "./cron/jobs.ts";
import { CronScheduler } from "./cron/scheduler.ts";
import { DeliveryRouter } from "./delivery.ts";
import { FeishuAdapter } from "./platforms/feishu.ts";
import type { GatewayConfig, InboundMessage, PlatformAdapter } from "./types.ts";

// ── Logging ──────────────────────────────────────────────────────────────

function log(...args: unknown[]): void {
	const ts = new Date().toISOString().slice(0, 19).replace("T", " ");
	process.stderr.write(`[${ts}] ${args.join(" ")}\n`);
}

// ── Runner ───────────────────────────────────────────────────────────────

export class GatewayRunner {
	private config: GatewayConfig;
	private adapters: PlatformAdapter[] = [];
	private router: DeliveryRouter;
	private scheduler: CronScheduler | null = null;
	private agent: Awaited<ReturnType<typeof createAgentSessionHandle>> | null = null;
	private stopping = false;

	constructor(configPath: string) {
		this.config = loadGatewayConfig(resolve(configPath));
		this.router = new DeliveryRouter();
	}

	// ── Lifecycle ──────────────────────────────────────────────────────

	async start(): Promise<void> {
		log("Gateway starting...");

		// 1. Create agent session
		this.agent = await createAgentSessionHandle(this.config);
		log("Agent session created");

		// 2. Initialize adapters
		await this.initAdapters();

		// 3. Setup delivery router
		this.setupDelivery();

		// 4. Start cron
		await this.startCron();

		// 5. Subscribe agent output to delivery
		this.setupAgentOutput();

		log("Gateway started successfully");
		this.printStatus();
	}

	async stop(): Promise<void> {
		if (this.stopping) return;
		this.stopping = true;

		log("Gateway shutting down...");

		// Stop cron first
		if (this.scheduler) {
			this.scheduler.stop();
			log("Cron scheduler stopped");
		}

		// Disconnect adapters
		for (const adapter of this.adapters) {
			try {
				await adapter.disconnect();
				log(`${adapter.displayName} disconnected`);
			} catch (err) {
				log(`${adapter.displayName} disconnect error:`, err);
			}
		}

		// Dispose agent
		if (this.agent) {
			await this.agent.dispose();
		}

		log("Gateway stopped");
	}

	// ── Adapter initialization ──────────────────────────────────────────

	private async initAdapters(): Promise<void> {
		const platforms = this.config.platforms;

		// Feishu
		if (platforms.feishu) {
			const feishuConfig = platforms.feishu as Record<string, unknown>;
			// coerceFeishuConfig imported from config module
			const { coerceFeishuConfig } = await import("./config.ts");
			const config = coerceFeishuConfig(feishuConfig);
			const adapter = new FeishuAdapter(config);

			adapter.onMessage(async (msg: InboundMessage) => {
				log(`[DEBUG] Message received: ${msg.text.slice(0, 50)}`);
				await this.handleInboundMessage(msg);
			});

			await adapter.connect();
			this.adapters.push(adapter);
			this.router.registerAdapter(adapter);
			log("Feishu adapter connected");

			// Auto-set home channel
			if (this.config.cron.homeChannel?.platform === "feishu") {
				this.router.setHomeChannel("feishu", this.config.cron.homeChannel.target);
			}
		}

		// Future: Telegram, Discord, etc.
	}

	// ── Delivery setup ──────────────────────────────────────────────────

	private setupDelivery(): void {
		// Register home channels from config
		if (this.config.cron.homeChannel) {
			this.router.setHomeChannel(this.config.cron.homeChannel.platform, this.config.cron.homeChannel.target);
		}
	}

	// ── Cron setup ──────────────────────────────────────────────────────

	private async startCron(): Promise<void> {
		if (!this.config.cron.enabled) {
			log("Cron disabled");
			return;
		}

		if (!this.agent) return;

		const jobsDir = this.config.cron.jobsDir.replace(/^~(?=$|\/)/, homedir());
		const outputDir = this.config.cron.outputDir.replace(/^~(?=$|\/)/, homedir());

		const store = new JobStore(jobsDir, outputDir);
		this.scheduler = new CronScheduler(store, this.agent, this.router, this.config.cron);
		this.scheduler.start();

		const jobs = store.list();
		log(`Cron scheduler started (${jobs.length} jobs)`);
	}

	// ── Agent output routing ────────────────────────────────────────────

	private setupAgentOutput(): void {
		if (!this.agent) return;

		// This handles agent output from platform-triggered messages.
		// The DeliveryRouter's createStreamingHandler is used per-inbound-message
		// to route output back to the right chat.
		//
		// For now, platform messages route via handleInboundMessage below.
		// Global agent output (e.g. from extensions using sendUserMessage) is
		// logged but not routed to any chat.
	}

	// ── Message handling ────────────────────────────────────────────────

	private async handleInboundMessage(msg: InboundMessage): Promise<void> {
		if (!this.agent) {
			log("[DEBUG] No agent available");
			return;
		}

		log(
			`<${msg.source.platform}:${msg.source.chatId}>` +
				` ${msg.source.userId.slice(0, 8)}: ${msg.text.slice(0, 80)}`,
		);

		// Attach streaming handler for output routing
		const handler = this.router.createStreamingHandler(
			{ platform: msg.source.platform, target: msg.source.chatId },
			msg.source,
		);

		const unsubscribe = this.agent.onOutput(handler);

		try {
			// Prepend source context so agent knows where the message came from
			const context = buildSourceContext(msg);
			const promptText = context ? `${context}\n\n${msg.text}` : msg.text;

			if (this.agent.isBusy()) {
				log("[DEBUG] Agent busy, steering message");
				await this.agent.steer(promptText);
			} else {
				log("[DEBUG] Agent idle, prompting");
				await this.agent.prompt(promptText, msg.images.length > 0 ? msg.images : undefined);
				log("[DEBUG] Prompt completed");
			}
		} catch (err) {
			log("Agent prompt error:", err);
		} finally {
			// Let the agent finish, then unsubscribe
			if (this.agent) {
				await this.agent.waitForIdle();
			}
			unsubscribe();
		}
	}

	// ── Status ──────────────────────────────────────────────────────────

	private printStatus(): void {
		const platformNames = this.adapters.map((a) => a.displayName).join(", ");
		log(`Active platforms: ${platformNames || "none"}`);
		if (this.scheduler) {
			const jobs = this.scheduler.listJobs();
			const active = jobs.filter((j) => !j.paused).length;
			log(`Cron: ${active}/${jobs.length} active jobs`);
		}
	}
}

// ── Source context builder ───────────────────────────────────────────────

function buildSourceContext(msg: InboundMessage): string {
	const parts: string[] = [];

	parts.push(`[来自 ${msg.source.platform === "feishu" ? "飞书" : msg.source.platform}]`);

	if (msg.source.isGroup) {
		parts.push(`群聊: ${msg.source.chatName || "未知群"}`);
		parts.push(`发送者: ${msg.source.userName || msg.source.userId}`);
	} else {
		parts.push(`私聊: ${msg.source.userName || msg.source.userId}`);
	}

	if (msg.source.threadId) {
		parts.push(`话题: ${msg.source.threadId}`);
	}

	return parts.join("\n");
}
