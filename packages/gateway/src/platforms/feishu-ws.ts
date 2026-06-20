/**
 * Feishu WebSocket long-connection client.
 *
 * Implements the real Feishu long-connection protocol:
 *  1. Discover the WS endpoint via POST /callback/ws/endpoint (AppID/AppSecret)
 *  2. Connect to the returned URL (protobuf binary frames)
 *  3. Send periodic PING control frames
 *  4. Receive DATA frames, reassemble multi-part messages, emit event payloads
 *  5. ACK each DATA frame with a Response
 *  6. Auto-reconnect on disconnect
 */

import { parse } from "node:url";
import WebSocket from "ws";
import {
	buildPingFrame,
	decodeFrame,
	encodeFrame,
	FRAME_CONTROL,
	FRAME_DATA,
	HDR_BIZ_RT,
	HDR_MESSAGE_ID,
	HDR_SEQ,
	HDR_SUM,
	HDR_TYPE,
	headerValue,
	MSG_EVENT,
	MSG_PONG,
	type ProtoFrame,
	setHeader,
} from "./feishu-proto.ts";

// ── Types ────────────────────────────────────────────────────────────────

export interface WSClientConfig {
	appId: string;
	appSecret: string;
	domainUrl: string; // https://open.feishu.cn or https://open.larksuite.com
}

interface EndpointResponse {
	code: number;
	msg?: string;
	data?: {
		URL: string;
		ClientConfig?: {
			ReconnectCount?: number;
			ReconnectInterval?: number;
			ReconnectNonce?: number;
			PingInterval?: number;
		};
	};
}

export interface WSClientCallbacks {
	onEvent: (payload: Buffer) => void;
	onLog?: (message: string) => void;
}

// ── Client ───────────────────────────────────────────────────────────────

const DEFAULT_PING_INTERVAL = 30; // seconds
const DEFAULT_RECONNECT_INTERVAL = 120; // seconds
const DEFAULT_RECONNECT_NONCE = 30; // seconds
const _RECONNECT_MAX_ATTEMPTS = -1; // infinite

export class FeishuWSClient {
	private config: WSClientConfig;
	private callbacks: WSClientCallbacks;

	private ws: WebSocket | null = null;
	private connId = "";
	private serviceId = 0;

	private pingTimer: ReturnType<typeof setInterval> | null = null;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private shouldReconnect = false;

	private pingInterval = DEFAULT_PING_INTERVAL;
	private reconnectInterval = DEFAULT_RECONNECT_INTERVAL;
	private reconnectNonce = DEFAULT_RECONNECT_NONCE;

	// Multi-part message reassembly cache: message_id → { sum, parts: Buffer[] }
	private fragmentCache = new Map<string, { sum: number; parts: Buffer[] }>();
	private fragmentCleanupTimer: ReturnType<typeof setInterval> | null = null;

	constructor(config: WSClientConfig, callbacks: WSClientCallbacks) {
		this.config = config;
		this.callbacks = callbacks;
	}

	// ── Lifecycle ──────────────────────────────────────────────────────

	async connect(): Promise<void> {
		this.shouldReconnect = true;
		await this.doConnect();
	}

	async disconnect(): Promise<void> {
		this.shouldReconnect = false;

		if (this.pingTimer) {
			clearInterval(this.pingTimer);
			this.pingTimer = null;
		}
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		if (this.fragmentCleanupTimer) {
			clearInterval(this.fragmentCleanupTimer);
			this.fragmentCleanupTimer = null;
		}

		if (this.ws) {
			try {
				this.ws.close(1000, "Gateway shutdown");
			} catch {
				// Ignore close errors
			}
			this.ws = null;
		}
	}

	get connected(): boolean {
		return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
	}

	// ── Endpoint discovery ─────────────────────────────────────────────

	private async discoverEndpoint(): Promise<string> {
		const response = await fetch(`${this.config.domainUrl}/callback/ws/endpoint`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				locale: "zh",
				"User-Agent": "pi-gateway/1.0",
			},
			body: JSON.stringify({
				AppID: this.config.appId,
				AppSecret: this.config.appSecret,
			}),
		});

		if (!response.ok) {
			throw new Error(`Endpoint discovery failed: HTTP ${response.status}`);
		}

		const data = (await response.json()) as EndpointResponse;
		if (data.code !== 0 || !data.data?.URL) {
			throw new Error(`Endpoint discovery error: code=${data.code} msg=${data.msg ?? "unknown"}`);
		}

		// Apply server-pushed client config
		if (data.data.ClientConfig) {
			const c = data.data.ClientConfig;
			if (c.PingInterval !== undefined) this.pingInterval = c.PingInterval;
			if (c.ReconnectInterval !== undefined) this.reconnectInterval = c.ReconnectInterval;
			if (c.ReconnectNonce !== undefined) this.reconnectNonce = c.ReconnectNonce;
		}

		return data.data.URL;
	}

	// ── Connection ─────────────────────────────────────────────────────

	private async doConnect(): Promise<void> {
		const wsUrl = await this.discoverEndpoint();

		// Extract device_id and service_id from the URL query string
		const parsed = parse(wsUrl, true);
		const deviceId = parsed.query.device_id as string | undefined;
		const serviceIdStr = parsed.query.service_id as string | undefined;
		this.connId = deviceId ?? "";
		this.serviceId = serviceIdStr ? parseInt(serviceIdStr, 10) || 0 : 0;

		this.log(`Connecting to WS (conn_id=${this.connId}, service=${this.serviceId})`);

		this.ws = new WebSocket(wsUrl);

		await new Promise<void>((resolve, reject) => {
			if (!this.ws) return reject(new Error("WebSocket not created"));

			this.ws.once("open", () => {
				this.log("WebSocket connected");
				resolve();
			});

			this.ws.once("error", (err: Error) => {
				reject(err);
			});
		});

		// Set up persistent handlers
		this.ws.on("message", (data: Buffer) => this.handleMessage(data));
		this.ws.on("close", (code: number, reason: Buffer) => {
			this.log(`WebSocket closed: code=${code} reason=${reason.toString()}`);
			this.ws = null;
			this.stopPing();
			if (this.shouldReconnect) {
				this.scheduleReconnect();
			}
		});
		this.ws.on("error", (err: Error) => {
			this.log(`WebSocket error: ${err.message}`);
		});

		this.startPing();
		this.startFragmentCleanup();
	}

	// ── Heartbeat ──────────────────────────────────────────────────────

	private startPing(): void {
		this.stopPing();
		this.pingTimer = setInterval(() => {
			this.sendPing();
		}, this.pingInterval * 1000);
		this.pingTimer.unref?.();
	}

	private stopPing(): void {
		if (this.pingTimer) {
			clearInterval(this.pingTimer);
			this.pingTimer = null;
		}
	}

	private sendPing(): void {
		if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
		const frame = buildPingFrame(this.serviceId);
		this.sendFrame(frame);
	}

	// ── Frame I/O ──────────────────────────────────────────────────────

	private sendFrame(frame: ProtoFrame): void {
		if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
		const data = encodeFrame(frame);
		this.ws.send(data, { binary: true });
	}

	private handleMessage(raw: Buffer): void {
		try {
			const frame = decodeFrame(raw);

			if (frame.method === FRAME_CONTROL) {
				this.handleControlFrame(frame);
			} else if (frame.method === FRAME_DATA) {
				this.handleDataFrame(frame);
			}
		} catch (err) {
			this.log(`Frame handling error: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	// ── Control frames (ping/pong) ─────────────────────────────────────

	private handleControlFrame(frame: ProtoFrame): void {
		const type = headerValue(frame, HDR_TYPE);
		if (type === MSG_PONG) {
			// Server may push updated client config in pong payload
			if (frame.payload && frame.payload.length > 0) {
				try {
					const config = JSON.parse(frame.payload.toString("utf-8")) as {
						PingInterval?: number;
						ReconnectInterval?: number;
						ReconnectNonce?: number;
						ReconnectCount?: number;
					};
					if (config.PingInterval !== undefined) {
						this.pingInterval = config.PingInterval;
						this.startPing(); // restart with new interval
					}
					if (config.ReconnectInterval !== undefined) this.reconnectInterval = config.ReconnectInterval;
					if (config.ReconnectNonce !== undefined) this.reconnectNonce = config.ReconnectNonce;
				} catch {
					// Non-critical
				}
			}
		}
	}

	// ── Data frames (events) ───────────────────────────────────────────

	private handleDataFrame(frame: ProtoFrame): void {
		const msgId = headerValue(frame, HDR_MESSAGE_ID) ?? "";
		const sumStr = headerValue(frame, HDR_SUM);
		const seqStr = headerValue(frame, HDR_SEQ);
		const type = headerValue(frame, HDR_TYPE);

		let payload: Buffer | null = frame.payload ?? Buffer.alloc(0);

		// Multi-part message reassembly
		if (sumStr && parseInt(sumStr, 10) > 1) {
			const sum = parseInt(sumStr, 10);
			const seq = seqStr ? parseInt(seqStr, 10) : 0;
			payload = this.reassemble(msgId, sum, seq, payload);
			if (payload === null) return; // not all parts received yet
		}

		const startTime = Date.now();

		try {
			if (type === MSG_EVENT) {
				this.callbacks.onEvent(payload);
			}
		} finally {
			// ACK the data frame with a Response
			const elapsed = Date.now() - startTime;
			setHeader(frame, HDR_BIZ_RT, String(elapsed));

			const responseJson = JSON.stringify({ code: 0 });
			frame.payload = Buffer.from(responseJson, "utf-8");
			frame.method = FRAME_DATA;
			this.sendFrame(frame);
		}
	}

	private reassemble(msgId: string, sum: number, seq: number, data: Buffer): Buffer | null {
		let entry = this.fragmentCache.get(msgId);
		if (!entry) {
			entry = { sum, parts: new Array(sum).fill(null) };
			this.fragmentCache.set(msgId, entry);
		}
		entry.parts[seq] = data;

		// Check if all parts are present
		if (entry.parts.some((p) => p === null)) return null;

		// All parts received — concatenate
		this.fragmentCache.delete(msgId);
		return Buffer.concat(entry.parts.filter((p): p is Buffer => p !== null));
	}

	private startFragmentCleanup(): void {
		if (this.fragmentCleanupTimer) return;
		this.fragmentCleanupTimer = setInterval(
			() => {
				// Clear stale fragments (older than 5 minutes — well beyond reassembly window)
				if (this.fragmentCache.size > 0) {
					this.fragmentCache.clear();
				}
			},
			5 * 60 * 1000,
		);
		this.fragmentCleanupTimer.unref?.();
	}

	// ── Reconnect ──────────────────────────────────────────────────────

	private scheduleReconnect(): void {
		if (this.reconnectTimer) return;

		const jitter = Math.random() * this.reconnectNonce;
		const delay = (this.reconnectInterval + jitter) * 1000;

		this.log(`Reconnecting in ${Math.round(delay / 1000)}s...`);
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null;
			if (!this.shouldReconnect) return;
			this.doConnect().catch((err) => {
				this.log(`Reconnect failed: ${err instanceof Error ? err.message : String(err)}`);
				this.scheduleReconnect();
			});
		}, delay);
		this.reconnectTimer.unref?.();
	}

	// ── Logging ────────────────────────────────────────────────────────

	private log(message: string): void {
		this.callbacks.onLog?.(`[FeishuWS] ${message}`);
	}
}
