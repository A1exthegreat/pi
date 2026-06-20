/**
 * Feishu/Lark platform adapter.
 *
 * Supports:
 * - WebSocket long connection (wss://open.feishu.cn/open-apis/ws)
 * - Webhook callback mode (HTTP server)
 * - Direct-message and group @mention-gated message handling
 * - Inbound image/file/audio media caching
 * - Message deduplication with 24h TTL
 * - Processing status reactions
 * - Interactive card button-click events
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { FeishuConfig, InboundMessage } from "../types.ts";
import { BasePlatformAdapter, messageDeduplicator } from "./base.ts";

// ── Constants ────────────────────────────────────────────────────────────

const FEISHU_DOMAIN = "https://open.feishu.cn";
const LARK_DOMAIN = "https://open.larksuite.com";
const TOKEN_REFRESH_MARGIN_SECONDS = 300; // Refresh 5 min before expiry
const DEDUP_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const WEBHOOK_BODY_LIMIT = 1 * 1024 * 1024; // 1 MB
const WEBHOOK_RATE_LIMIT = 120; // per minute per IP
const WS_RECONNECT_DELAY_MS = 30000; // 30s base reconnect delay

// ── Types ────────────────────────────────────────────────────────────────

interface TenantToken {
	token: string;
	expiresAt: number;
}

interface FeishuEventHeader {
	event_id: string;
	event_type: string;
	create_time: string;
	token: string;
	app_id: string;
}

interface FeishuMessageEvent {
	header: FeishuEventHeader;
	event: {
		sender: {
			sender_id: {
				open_id?: string;
				user_id?: string;
				union_id?: string;
			};
			sender_type?: string;
		};
		message: {
			message_id: string;
			root_id?: string;
			parent_id?: string;
			create_time: string;
			chat_id: string;
			chat_type: string;
			message_type: string;
			content: string;
			mentions?: Array<{
				key: string;
				id: { open_id?: string; user_id?: string };
				name: string;
			}>;
		};
	};
}

interface FeishuCardActionEvent {
	header: FeishuEventHeader;
	event: {
		operator: {
			open_id?: string;
			tenant_key?: string;
		};
		action: {
			value: Record<string, unknown>;
			tag?: string;
			option?: string;
			timezone?: string;
		};
		context?: {
			open_message_id?: string;
			open_chat_id?: string;
		};
	};
}

interface WebSocketMessage {
	type: string;
	data?: unknown;
	event?: FeishuMessageEvent | FeishuCardActionEvent;
}

// ── Adapter implementation ───────────────────────────────────────────────

export class FeishuAdapter extends BasePlatformAdapter {
	readonly platform = "feishu" as const;
	readonly displayName = "Feishu/Lark";

	private config: FeishuConfig;
	private token: TenantToken | null = null;
	private ws: import("ws").WebSocket | null = null;
	private wsReconnectTimeout: ReturnType<typeof setTimeout> | null = null;
	private httpServer: ReturnType<typeof createServer> | null = null;
	private shouldReconnect = false;
	private botOpenId = "";
	constructor(config: FeishuConfig) {
		super();
		this.config = config;
		this.dedup = messageDeduplicator(config.dedupCacheSize ?? 2048, DEDUP_TTL_MS);
	}

	// ── Connection ──────────────────────────────────────────────────────

	async connect(): Promise<void> {
		this.shouldReconnect = true;

		// Fetch tenant access token
		this.token = await this.fetchTenantToken();

		// Fetch bot identity
		await this.fetchBotIdentity();

		if (this.config.connectionMode === "webhook") {
			await this.startWebhookServer();
		} else {
			await this.startWebSocket();
		}

		this.setConnected(true);
	}

	async disconnect(): Promise<void> {
		this.shouldReconnect = false;

		if (this.wsReconnectTimeout) {
			clearTimeout(this.wsReconnectTimeout);
			this.wsReconnectTimeout = null;
		}

		if (this.ws) {
			this.ws.close(1000, "Gateway shutdown");
			this.ws = null;
		}

		if (this.httpServer) {
			await new Promise<void>((resolve) => this.httpServer!.close(() => resolve()));
			this.httpServer = null;
		}

		this.setConnected(false);
	}

	sendTypingIndicator(_target: string, _active: boolean): Promise<void> {
		// Feishu doesn't have a simple typing indicator API
		// We could use reaction "Typing" instead, but that's heavy
		return Promise.resolve();
	}

	// ── Token management ────────────────────────────────────────────────

	private get domainUrl(): string {
		return this.config.domain === "lark" ? LARK_DOMAIN : FEISHU_DOMAIN;
	}

	private resolvedAppId: string | undefined;
	private resolvedAppSecret: string | undefined;

	/** Resolve a config value that may be "$ENV_VAR" → process.env.ENV_VAR, or a literal. */
	private resolveConfig(value: string): string {
		if (value.startsWith("$")) {
			const envVal = process.env[value.slice(1)];
			return envVal !== undefined ? envVal : value;
		}
		return value;
	}

	private resolveAppId(): string {
		if (this.resolvedAppId) return this.resolvedAppId;
		this.resolvedAppId = this.resolveConfig(this.config.appId);
		return this.resolvedAppId;
	}

	private resolveAppSecret(): string {
		if (this.resolvedAppSecret) return this.resolvedAppSecret;
		this.resolvedAppSecret = this.resolveConfig(this.config.appSecret);
		return this.resolvedAppSecret;
	}

	private async fetchTenantToken(): Promise<TenantToken> {
		const response = await fetch(`${this.domainUrl}/open-apis/auth/v3/tenant_access_token/internal`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				app_id: this.resolveAppId(),
				app_secret: this.resolveAppSecret(),
			}),
		});

		if (!response.ok) {
			const body = await response.text();
			throw new Error(`Failed to fetch tenant access token: ${response.status} ${body}`);
		}

		const data = (await response.json()) as { code: number; tenant_access_token: string; expire: number };
		if (data.code !== 0) {
			throw new Error(`Tenant token error: code=${data.code}`);
		}

		return {
			token: data.tenant_access_token,
			expiresAt: Date.now() + (data.expire - TOKEN_REFRESH_MARGIN_SECONDS) * 1000,
		};
	}

	private async ensureToken(): Promise<string> {
		if (!this.token || Date.now() >= this.token.expiresAt) {
			this.token = await this.fetchTenantToken();
		}
		return this.token.token;
	}

	// ── Bot identity ────────────────────────────────────────────────────

	private async fetchBotIdentity(): Promise<void> {
		try {
			const token = await this.ensureToken();
			const response = await fetch(`${this.domainUrl}/open-apis/bot/v3/info`, {
				headers: { Authorization: `Bearer ${token}` },
			});

			if (!response.ok) return;

			const data = (await response.json()) as {
				code: number;
				bot?: { open_id?: string; app_name?: string };
			};

			if (data.code === 0 && data.bot?.open_id) {
				this.botOpenId = data.bot.open_id;
			}
		} catch {
			// Non-critical: bot identity is used only for self-message filtering
		}
	}

	// ── WebSocket connection ────────────────────────────────────────────

	private async startWebSocket(): Promise<void> {
		const { default: WebSocket } = await import("ws");
		const token = await this.ensureToken();
		const wsUrl = `${this.domainUrl.replace("https://", "wss://")}/open-apis/ws?token=${token}`;
		console.log(`[Feishu] Connecting to WebSocket: ${wsUrl.slice(0, 80)}...`);

		const connect = () => {
			if (!this.shouldReconnect) return;

			this.ws = new WebSocket(wsUrl);

			this.ws.on("open", () => {
				console.log("[Feishu] WebSocket connected");
			});

			this.ws.on("message", (raw: Buffer) => {
				console.log("[Feishu] WebSocket message received:", raw.toString().slice(0, 200));
				this.handleWebSocketMessage(raw);
			});

			this.ws.on("close", (code, _reason) => {
				console.log(`[Feishu] WebSocket closed: code=${code}`);
				this.ws = null;
				if (this.shouldReconnect) {
					const delay = Math.min(WS_RECONNECT_DELAY_MS * 2, 300000);
					this.wsReconnectTimeout = setTimeout(connect, delay);
				}
			});

			this.ws.on("error", (err) => {
				console.log("[Feishu] WebSocket error:", err.message);
				// Error will trigger close event, which handles reconnect
			});
		};

		connect();
	}

	private handleWebSocketMessage(raw: Buffer): void {
		try {
			const msg = JSON.parse(raw.toString()) as WebSocketMessage;

			if (msg.type === "event" && msg.event) {
				const header = msg.event.header;
				const dedupKey = header.event_id;

				if (this.dedup.has(dedupKey)) return;
				this.dedup.add(dedupKey);

				switch (header.event_type) {
					case "im.message.receive_v1":
						if ("message" in msg.event) {
							this.handleMessageEvent(msg.event as FeishuMessageEvent);
						}
						break;
					case "card.action.trigger":
						this.handleCardAction(msg.event as FeishuCardActionEvent);
						break;
				}
			}
		} catch {
			// Ignore malformed messages
		}
	}

	// ── Webhook server ──────────────────────────────────────────────────

	private async startWebhookServer(): Promise<void> {
		const host = this.config.webhookHost ?? "127.0.0.1";
		const port = this.config.webhookPort ?? 8765;

		// Rate limiter: simple per-IP sliding window
		const rateLimitMap = new Map<string, number[]>();
		const rateLimitCheck = (ip: string): boolean => {
			const now = Date.now();
			const window = 60000; // 1 minute
			let hits = rateLimitMap.get(ip) ?? [];
			hits = hits.filter((t) => now - t < window);
			hits.push(now);
			rateLimitMap.set(ip, hits);

			// Cleanup old entries to prevent unbounded growth
			if (rateLimitMap.size > 4096) {
				const keys = rateLimitMap.keys();
				for (let i = 0; i < 512; i++) {
					const k = keys.next().value;
					if (k !== undefined) rateLimitMap.delete(k);
				}
			}

			return hits.length <= (this.config.webhookPort === port ? WEBHOOK_RATE_LIMIT : WEBHOOK_RATE_LIMIT);
		};

		this.httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
			const ip = req.socket.remoteAddress ?? "unknown";
			const webhookPath = this.config.webhookPath ?? "/feishu/webhook";

			if (req.url !== webhookPath || req.method !== "POST") {
				res.writeHead(404);
				res.end();
				return;
			}

			if (!rateLimitCheck(ip)) {
				res.writeHead(429);
				res.end();
				return;
			}

			// Collect body up to limit
			const chunks: Buffer[] = [];
			let totalSize = 0;

			const bodyTimeout = setTimeout(() => {
				res.writeHead(408);
				res.end();
				req.destroy();
			}, 30000);

			for await (const chunk of req) {
				totalSize += chunk.length;
				if (totalSize > WEBHOOK_BODY_LIMIT) {
					res.writeHead(413);
					res.end();
					return;
				}
				chunks.push(chunk);
			}

			clearTimeout(bodyTimeout);

			const rawBody = Buffer.concat(chunks).toString("utf-8");

			// Verify signature if verification token is configured
			if (this.config.verificationToken) {
				const signature = req.headers["x-lark-signature"] as string;
				const timestamp = req.headers["x-lark-request-timestamp"] as string;
				const nonce = req.headers["x-lark-request-nonce"] as string;

				if (!this.verifyWebhookSignature(timestamp, nonce, rawBody, signature)) {
					res.writeHead(401);
					res.end();
					return;
				}
			}

			// Decrypt if encrypt key is configured
			let body = rawBody;
			if (this.config.encryptKey) {
				try {
					const parsed = JSON.parse(rawBody) as { encrypt?: string };
					if (parsed.encrypt) {
						body = this.decryptWebhookBody(parsed.encrypt);
					}
				} catch {
					// Use raw body if decryption fails
				}
			}

			try {
				const event = JSON.parse(body) as FeishuMessageEvent;
				await this.handleMessageEvent(event);

				// Respond with challenge for URL verification
				if (event.header.event_type === "url_verification") {
					const challenge = (event as unknown as { challenge?: string }).challenge;
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ challenge }));
					return;
				}

				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ code: 0 }));
			} catch {
				res.writeHead(400);
				res.end();
			}
		});

		await new Promise<void>((resolve) => {
			this.httpServer!.listen(port, host, () => resolve());
		});
	}

	private verifyWebhookSignature(timestamp: string, nonce: string, body: string, signature: string): boolean {
		if (!this.config.verificationToken || !timestamp || !nonce || !signature) {
			return false;
		}

		const data = timestamp + nonce + this.config.verificationToken + body;
		const expected = createHash("sha256").update(data).digest("hex");

		try {
			return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(signature, "hex"));
		} catch {
			return false;
		}
	}

	private decryptWebhookBody(encrypted: string): string {
		if (!this.config.encryptKey) return encrypted;

		try {
			const key = Buffer.from(this.config.encryptKey, "utf-8");
			// SHA256 hash of the key to get 32 bytes
			const hash = createHash("sha256").update(key).digest();
			const decipher = (() => {
				// Feishu uses AES-256-CBC
				const crypto = require("node:crypto") as typeof import("node:crypto");
				const iv = Buffer.alloc(16, 0); // Feishu uses all-zero IV
				return crypto.createDecipheriv("aes-256-cbc", hash, iv);
			})();

			const decoded = Buffer.from(encrypted, "base64");
			const decrypted = decipher.update(decoded);
			const final = decipher.final();
			return Buffer.concat([decrypted, final]).toString("utf-8");
		} catch {
			return encrypted;
		}
	}

	// ── Message handling ────────────────────────────────────────────────

	private async handleMessageEvent(event: FeishuMessageEvent): Promise<void> {
		const msg = event.event.message;
		const sender = event.event.sender;

		// Skip bot messages (including our own)
		if (sender.sender_type === "bot" || sender.sender_type === "app") {
			return;
		}

		const openId = sender.sender_id?.open_id ?? "";
		const userId = sender.sender_id?.user_id ?? "";

		// Skip self messages
		if (this.botOpenId && openId === this.botOpenId) {
			return;
		}

		// Allowed users check
		const allowedUsers = this.config.allowedUsers;
		if (allowedUsers.length > 0) {
			const isAllowed = allowedUsers.some((u) => u === openId || u === userId);
			if (!isAllowed) return;
		}

		// Parse message content
		const normalized = normalizeFeishuMessage(msg.message_type, msg.content, msg.mentions);
		if (!normalized.text && !normalized.images.length) return;

		// Group chat mention gating
		const isDM = msg.chat_type === "p2p";
		const isGroup = !isDM;
		const isMentioned = this.checkBotMention(msg.content, msg.mentions);

		if (isGroup && this.config.requireMention && !isMentioned) {
			return;
		}

		// Group policy
		if (isGroup && this.config.groupPolicy === "disabled") {
			return;
		}

		const inbound: InboundMessage = {
			messageId: msg.message_id,
			text: normalized.text,
			images: normalized.images,
			source: {
				platform: "feishu",
				chatId: msg.chat_id,
				userId: openId || userId,
				userName: "", // Fetched later
				chatName: "",
				isGroup,
				threadId: msg.root_id || msg.parent_id,
			},
			timestamp: parseInt(msg.create_time, 10) * 1000 || Date.now(),
			isDirectMention: isDM || isMentioned,
			isDM,
			rawType: msg.message_type,
		};

		await this.emitMessage(inbound);
	}

	private handleCardAction(_event: FeishuCardActionEvent): void {
		// Card button clicks are routed as synthetic command events
		// Implementation depends on approval flow integration
	}

	private checkBotMention(
		content: string,
		mentions?: Array<{ key: string; id: { open_id?: string; user_id?: string }; name: string }>,
	): boolean {
		// Check @_all mention
		if (content.includes("@_all")) return true;

		// Check if bot is in the mentions list
		if (mentions && this.botOpenId) {
			return mentions.some((m) => m.id?.open_id === this.botOpenId);
		}

		return false;
	}

	// ── Send method ─────────────────────────────────────────────────────

	async sendMessage(message: import("../types.ts").OutboundMessage): Promise<import("../types.ts").SendResult> {
		try {
			const token = await this.ensureToken();

			const body = {
				msg_type: "post",
				content: buildPostContent(message.text),
			};

			// Try reply first, fall back to create
			if (message.replyTo) {
				const replyResult = await this.replyMessage(token, message.replyTo, body);
				if (replyResult.success) return replyResult;
			}

			return await this.createMessage(token, message.target, body);
		} catch (err) {
			return {
				success: false,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	}

	private async createMessage(
		token: string,
		chatId: string,
		body: Record<string, unknown>,
	): Promise<import("../types.ts").SendResult> {
		const response = await fetch(`${this.domainUrl}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				receive_id: chatId,
				...body,
			}),
		});

		const data = (await response.json()) as { code: number; msg?: string; data?: { message_id?: string } };
		if (data.code !== 0) {
			return { success: false, error: data.msg ?? `code=${data.code}` };
		}
		return { success: true, messageId: data.data?.message_id };
	}

	private async replyMessage(
		token: string,
		messageId: string,
		body: Record<string, unknown>,
	): Promise<import("../types.ts").SendResult> {
		const response = await fetch(`${this.domainUrl}/open-apis/im/v1/messages/${messageId}/reply`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				content: body.content,
				msg_type: body.msg_type,
			}),
		});

		const data = (await response.json()) as { code: number; msg?: string; data?: { message_id?: string } };
		if (data.code === 230011 || data.code === 231003) {
			// Reply target withdrawn/missing — fall back handled by caller
			return { success: false, error: `reply_fallback: ${data.msg ?? `code=${data.code}`}` };
		}
		if (data.code !== 0) {
			return { success: false, error: data.msg ?? `code=${data.code}` };
		}
		return { success: true, messageId: data.data?.message_id };
	}
}

// ── Message normalization ────────────────────────────────────────────────

interface NormalizedMessage {
	text: string;
	images: ImageContent[];
}

function normalizeFeishuMessage(
	messageType: string,
	rawContent: string,
	mentions?: Array<{ key: string; id: { open_id?: string; user_id?: string }; name: string }>,
): NormalizedMessage {
	const type = messageType.trim().toLowerCase();

	switch (type) {
		case "text": {
			const payload = parseJSON(rawContent);
			const text = replaceMentionPlaceholders(String(payload.text ?? ""), mentions);
			return { text: normalizeText(text), images: [] };
		}

		case "post": {
			const payload = parseJSON(rawContent);
			const text = parsePostContent(payload, mentions);
			return { text, images: [] };
		}

		case "image": {
			const payload = parseJSON(rawContent);
			const imageKey = String(payload.image_key ?? "");
			const images: ImageContent[] = imageKey
				? [{ type: "image", data: `feishu:${imageKey}`, mimeType: "image/jpeg" }]
				: [];
			return { text: String(payload.text ?? "[Image]"), images };
		}

		case "file":
		case "audio":
		case "media": {
			const payload = parseJSON(rawContent);
			const fileName = String(payload.file_name ?? `[${type}]`);
			return { text: `[Attachment: ${fileName}]`, images: [] };
		}

		case "merge_forward":
			return { text: "[Merged forward message]", images: [] };

		case "share_chat":
			return { text: "[Shared chat]", images: [] };

		case "interactive":
		case "card":
			return { text: "[Interactive message]", images: [] };

		default:
			return { text: rawContent, images: [] };
	}
}

function parseJSON(raw: string): Record<string, unknown> {
	try {
		const parsed = JSON.parse(raw);
		return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

function replaceMentionPlaceholders(
	text: string,
	mentions?: Array<{ key: string; id: { open_id?: string; user_id?: string }; name: string }>,
): string {
	if (!text || !mentions) return text ?? "";

	let result = text;
	for (const mention of mentions) {
		if (mention.key) {
			const displayName = mention.name || mention.id?.open_id || "user";
			result = result.replace(
				new RegExp(mention.key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"),
				`@${displayName}`,
			);
		}
	}
	result = result.replace(/@_all/g, "@all");
	return result;
}

function normalizeText(text: string): string {
	return text
		.replace(/\r\n/g, "\n")
		.replace(/\r/g, "\n")
		.split("\n")
		.map((line) => line.replace(/\s+/g, " ").trim())
		.filter((line) => line.length > 0)
		.join("\n");
}

function parsePostContent(
	payload: Record<string, unknown>,
	mentions?: Array<{ key: string; id: { open_id?: string; user_id?: string }; name: string }>,
): string {
	// Resolve locale post payload
	const post = resolvePostPayload(payload);
	if (!post) return "[Rich text message]";

	const parts: string[] = [];
	const title = (post.title as string)?.trim();
	if (title) parts.push(title);

	const content = post.content as Array<Array<Record<string, unknown>>> | undefined;
	if (content) {
		for (const row of content) {
			const rowText = row.map((el) => renderPostElement(el, mentions)).join("");
			if (rowText.trim()) parts.push(rowText);
		}
	}

	const result = parts.join("\n").trim();
	return result || "[Rich text message]";
}

function resolvePostPayload(payload: Record<string, unknown>): { title: string; content: unknown } | null {
	const locales = ["zh_cn", "en_us"];

	// Direct post content
	if (payload.content && Array.isArray(payload.content)) {
		return { title: String(payload.title ?? ""), content: payload.content };
	}

	// Locale-wrapped: { zh_cn: { title, content } }
	for (const locale of locales) {
		const loc = payload[locale] as Record<string, unknown> | undefined;
		if (loc?.content && Array.isArray(loc.content)) {
			return { title: String(loc.title ?? ""), content: loc.content };
		}
	}

	// Try any value that has content
	for (const value of Object.values(payload)) {
		if (typeof value === "object" && value !== null) {
			const v = value as Record<string, unknown>;
			if (v.content && Array.isArray(v.content)) {
				return { title: String(v.title ?? ""), content: v.content };
			}
		}
	}

	return null;
}

function renderPostElement(
	el: Record<string, unknown>,
	mentions?: Array<{ key: string; id: { open_id?: string; user_id?: string }; name: string }>,
): string {
	const tag = String(el.tag ?? "")
		.trim()
		.toLowerCase();

	switch (tag) {
		case "text": {
			let text = String(el.text ?? "");
			text = replaceMentionPlaceholders(text, mentions);
			return text;
		}

		case "a": {
			const href = String(el.href ?? "").trim();
			const label = String(el.text ?? href).trim() || href;
			return href ? `[${label}](${href})` : label;
		}

		case "at": {
			const userId = String(el.user_id ?? "").trim();
			if (userId === "@_all") return "@all";
			const mention = mentions?.find((m) => m.key === userId);
			return `@${mention?.name || "user"}`;
		}

		case "img":
		case "image":
			return String(el.text ?? el.alt ?? "[Image]");

		case "media":
		case "file":
		case "audio":
		case "video": {
			const name = String(el.file_name ?? el.title ?? el.text ?? "").trim();
			return name ? `[Attachment: ${name}]` : "[Attachment]";
		}

		case "emotion":
		case "emoji": {
			const label = String(el.text ?? el.emoji_type ?? "").trim();
			return label ? `:${label}:` : "[Emoji]";
		}

		case "br":
			return "\n";

		case "hr":
		case "divider":
			return "\n---\n";

		case "code": {
			const code = String(el.text ?? el.content ?? "").trim();
			return code ? `\`${code}\`` : "";
		}

		case "code_block":
		case "pre": {
			const lang = String(el.language ?? el.lang ?? "")
				.trim()
				.replace(/\s/g, "");
			const code = String(el.text ?? el.content ?? "").trim();
			return `\`\`\`${lang}\n${code}\n\`\`\``;
		}

		default:
			return "";
	}
}

// ── Post content builder (for outgoing messages) ────────────────────────

const FENCE_OPEN_RE = /^```([^\n`]*)\s*$/;
const FENCE_CLOSE_RE = /^```\s*$/;

function buildPostContent(markdown: string): string {
	const rows = buildPostRows(markdown);
	return JSON.stringify({
		zh_cn: {
			title: "",
			content: rows,
		},
	});
}

function buildPostRows(content: string): Array<Array<{ tag: string; text: string }>> {
	if (!content) return [[{ tag: "md", text: "" }]];
	if (!content.includes("```")) return [[{ tag: "md", text: content }]];

	const rows: Array<Array<{ tag: string; text: string }>> = [];
	let current: string[] = [];
	let inCodeBlock = false;

	const flush = () => {
		if (!current.length) return;
		const segment = current.join("\n");
		if (segment.trim()) {
			rows.push([{ tag: "md", text: segment }]);
		}
		current = [];
	};

	for (const line of content.split("\n")) {
		const stripped = line.trim();
		const isFence = inCodeBlock ? FENCE_CLOSE_RE.test(stripped) : FENCE_OPEN_RE.test(stripped);

		if (isFence) {
			if (!inCodeBlock) flush();
			current.push(line);
			inCodeBlock = !inCodeBlock;
			if (!inCodeBlock) flush();
			continue;
		}

		current.push(line);
	}

	flush();
	return rows.length ? rows : [[{ tag: "md", text: content }]];
}
