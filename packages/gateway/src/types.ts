import type { ImageContent } from "@earendil-works/pi-ai";

// ── Platform identity ────────────────────────────────────────────────────

export type PlatformType = "feishu" | "telegram" | "discord" | "slack" | "wecom" | "weixin" | "whatsapp" | string;

// ── Session source (describes where a message came from) ─────────────────

export interface SessionSource {
	platform: PlatformType;
	chatId: string;
	userId: string;
	userName: string;
	chatName: string;
	/** True when the message arrived in a group chat (vs DM) */
	isGroup: boolean;
	/** Thread/topic identifier within the chat, if applicable */
	threadId?: string;
}

// ── Inbound message from a platform adapter ──────────────────────────────

export interface InboundMessage {
	/** Platform-specific message ID for dedup */
	messageId: string;
	/** Normalized plain-text content (Markdown where the platform supports it) */
	text: string;
	/** Images attached to the message */
	images: ImageContent[];
	/** Source context */
	source: SessionSource;
	/** Raw timestamp from the platform */
	timestamp: number;
	/** Whether the user explicitly mentioned/addressed the bot */
	isDirectMention: boolean;
	/** Whether this is a DM (direct message, not a group/channel) */
	isDM: boolean;
	/** Original message type from the platform (text, image, post, etc.) */
	rawType: string;
}

// ── Outbound message to send to a platform ───────────────────────────────

export interface OutboundMessage {
	/** Target chat/thread to send to */
	target: string;
	/** Text content in Markdown format */
	text: string;
	/** Images to attach (platform-dependent support) */
	images?: ImageContent[];
	/** Reply to a specific source message */
	replyTo?: string;
	/** Whether to show a typing indicator while composing */
	showTyping?: boolean;
}

// ── Send result ──────────────────────────────────────────────────────────

export interface SendResult {
	success: boolean;
	messageId?: string;
	error?: string;
}

// ── Platform adapter interface (core extensibility point) ────────────────

export type MessageHandler = (message: InboundMessage) => void | Promise<void>;
export type EventHandler = (event: string, data: unknown) => void | Promise<void>;

export interface PlatformAdapter {
	/** Unique platform identifier */
	readonly platform: PlatformType;

	/** Human-readable name for logging */
	readonly displayName: string;

	/** Start the adapter (connect WS, start HTTP server, etc.) */
	connect(): Promise<void>;

	/** Stop the adapter gracefully */
	disconnect(): Promise<void>;

	/** Register a handler for inbound messages */
	onMessage(handler: MessageHandler): void;

	/** Register a handler for arbitrary platform events */
	onEvent(handler: EventHandler): void;

	/** Send a message through the platform */
	sendMessage(message: OutboundMessage): Promise<SendResult>;

	/** Show or hide typing indicator for a chat */
	sendTypingIndicator(target: string, active: boolean): Promise<void>;

	/** Whether the adapter is currently connected */
	readonly connected: boolean;
}

// ── Delivery target (routes agent output back to a platform) ─────────────

export interface DeliveryTarget {
	platform: PlatformType;
	target: string; // chat/thread ID
	replyTo?: string;
}

// ── Cron job definition ──────────────────────────────────────────────────

export interface CronJob {
	id: string;
	name: string;
	/** Cron expression (e.g. "0 9 * * 1-5") */
	schedule: string;
	/** Prompt template to send to the agent */
	prompt: string;
	/** Where to deliver output */
	deliver: DeliveryTarget | "origin";
	/** Skills to load before running */
	skills: string[];
	/** Whether the job is paused */
	paused: boolean;
	/** Timestamp of when the job was created */
	createdAt: number;
	/** Timestamp of last successful run */
	lastRunAt?: number;
	/** Timestamp of next scheduled run */
	nextRunAt?: number;
	/** Error message from last failed run */
	lastError?: string;
}

// ── Blueprint: parameterized cron job template ───────────────────────────

export interface BlueprintSlot {
	name: string;
	type: "time" | "enum" | "text" | "weekdays";
	label: string;
	default?: string | number;
	options?: string[];
	optional?: boolean;
	help?: string;
	strict?: boolean;
}

export interface AutomationBlueprint {
	key: string;
	title: string;
	description: string;
	category: string;
	/** Cron expression with {slotName} placeholders */
	scheduleTemplate: string;
	/** Prompt template with {slotName} placeholders */
	promptTemplate: string;
	slots: BlueprintSlot[];
	deliverDefault: string;
	skills: string[];
	tags: string[];
}

// ── Custom provider config (mirrors pi-coding-agent's ProviderConfigInput) ──
/**
 * Minimal description of a model exposed by a custom provider.
 * api: must be "openai-completions" for cstcloud/ustc-llm/dashscope.
 */
export interface CustomProviderModel {
	id: string;
	name: string;
	reasoning: boolean;
	input: ("text" | "image")[];
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	contextWindow: number;
	maxTokens: number;
}

export interface CustomProviderConfig {
	name: string;
	baseUrl: string;
	apiKey: string;
	api?: string;
	models: CustomProviderModel[];
}

// ── Gateway configuration ────────────────────────────────────────────────

export interface FeishuConfig {
	appId: string;
	appSecret: string;
	/** "feishu" or "lark" */
	domain: "feishu" | "lark";
	/** "websocket" (long-lived connection) or "webhook" (HTTP callback) */
	connectionMode: "websocket" | "webhook";
	/** Encryption key for event decryption (webhook mode) */
	encryptKey?: string;
	/** Verification token for webhook validation */
	verificationToken?: string;
	/** Webhook server config */
	webhookHost?: string;
	webhookPort?: number;
	webhookPath?: string;
	/** Bot mention gating: users allowed to interact, empty = all */
	allowedUsers: string[];
	/** Group policy: "open" | "allowlist" | "disabled" */
	groupPolicy: "open" | "allowlist" | "disabled";
	/** Group chat: whether @-mention is required to trigger response */
	requireMention: boolean;
	/** Dedup cache size (LRU entries, default 2048) */
	dedupCacheSize?: number;
	/** Text batching: delay before sending batched text (seconds) */
	textBatchDelay?: number;
	/** Max characters per message (platform limit) */
	maxMessageLength?: number;
}

export interface HomeChannel {
	platform: PlatformType;
	target: string;
}

export interface CronConfig {
	/** Whether cron is enabled */
	enabled: boolean;
	/** Directory for cron job storage */
	jobsDir: string;
	/** Directory for cron output files */
	outputDir: string;
	/** Home channel for cron notifications (errors, summaries) */
	homeChannel?: HomeChannel;
	/** Tick interval in milliseconds (default 60000 = 1 minute) */
	tickIntervalMs?: number;
	/** Max concurrent cron jobs running at once */
	maxConcurrency?: number;
}

export interface GatewayConfig {
	/** Cron configuration */
	cron: CronConfig;
	/** Platform-specific configurations */
	platforms: Record<PlatformType, Record<string, unknown>>;
	/** Model override (overrides settings.json) */
	model?: {
		provider?: string;
		model?: string;
		thinking?: string;
	};
	/** API key override */
	apiKey?: string;
	/** Custom LLM providers (cstcloud, ustc-llm, dashscope, etc.) */
	customProviders?: CustomProviderConfig[];
	/** Working directory for the agent */
	cwd?: string;
	/** Pi agent directory override */
	agentDir?: string;
	/** Whether to disable built-in tools (only extension tools) */
	noBuiltinTools?: boolean;
	/** Specific tools to enable */
	tools?: string[];
}

// ── Agent session event: streaming output from the agent ─────────────────

export type AgentOutputEvent =
	| { type: "text_delta"; delta: string }
	| { type: "thinking_delta"; delta: string }
	| { type: "tool_start"; toolName: string }
	| { type: "tool_delta"; delta: string }
	| { type: "tool_end"; toolName: string; result: string }
	| { type: "turn_end"; messages: Record<string, unknown>[] }
	| { type: "error"; message: string };

export type AgentOutputHandler = (event: AgentOutputEvent) => void | Promise<void>;
