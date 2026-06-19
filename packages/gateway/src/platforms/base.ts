import type {
	EventHandler,
	InboundMessage,
	MessageHandler,
	OutboundMessage,
	PlatformAdapter,
	PlatformType,
	SendResult,
} from "../types.ts";

// ── Message deduplicator ─────────────────────────────────────────────────

export interface DedupStore {
	has(messageId: string): boolean;
	add(messageId: string): void;
	clear(): void;
	size(): number;
}

export function messageDeduplicator(maxSize: number = 2048, ttlMs: number = 24 * 60 * 60 * 1000): DedupStore {
	const entries = new Map<string, number>();

	// Periodic cleanup of expired entries
	const cleanupTimer = setInterval(
		() => {
			const now = Date.now();
			for (const [id, timestamp] of entries) {
				if (now - timestamp > ttlMs) {
					entries.delete(id);
				}
			}
		},
		Math.min(ttlMs, 60000),
	).unref();

	return {
		has(messageId: string): boolean {
			const timestamp = entries.get(messageId);
			if (timestamp === undefined) return false;
			if (Date.now() - timestamp > ttlMs) {
				entries.delete(messageId);
				return false;
			}
			return true;
		},

		add(messageId: string): void {
			// Evict oldest if at capacity
			if (entries.size >= maxSize && !entries.has(messageId)) {
				const oldest = entries.keys().next().value;
				if (oldest !== undefined) {
					entries.delete(oldest);
				}
			}
			entries.set(messageId, Date.now());
		},

		clear(): void {
			clearInterval(cleanupTimer);
			entries.clear();
		},

		size(): number {
			return entries.size;
		},
	};
}

// ── Abstract base adapter ────────────────────────────────────────────────

export abstract class BasePlatformAdapter implements PlatformAdapter {
	abstract readonly platform: PlatformType;
	abstract readonly displayName: string;

	protected messageHandlers: MessageHandler[] = [];
	protected eventHandlers: EventHandler[] = [];
	protected dedup: DedupStore = messageDeduplicator();

	private _connected = false;

	get connected(): boolean {
		return this._connected;
	}

	abstract connect(): Promise<void>;
	abstract disconnect(): Promise<void>;
	abstract sendMessage(message: OutboundMessage): Promise<SendResult>;
	abstract sendTypingIndicator(target: string, active: boolean): Promise<void>;

	onMessage(handler: MessageHandler): void {
		this.messageHandlers.push(handler);
	}

	onEvent(handler: EventHandler): void {
		this.eventHandlers.push(handler);
	}

	// ── Protected helpers for subclasses ─────────────────────────────

	protected setConnected(value: boolean): void {
		this._connected = value;
	}

	protected async emitMessage(message: InboundMessage): Promise<void> {
		// Dedup check
		if (message.messageId && this.dedup.has(message.messageId)) {
			return;
		}
		if (message.messageId) {
			this.dedup.add(message.messageId);
		}

		for (const handler of this.messageHandlers) {
			await handler(message);
		}
	}

	protected async emitEvent(event: string, data: unknown): Promise<void> {
		for (const handler of this.eventHandlers) {
			await handler(event, data);
		}
	}
}
