import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { AuthStorage, createAgentSession, ModelRegistry, SessionManager } from "@earendil-works/pi-coding-agent";
import type { AgentOutputHandler, GatewayConfig } from "./types.ts";

// ── Agent session wrapper ────────────────────────────────────────────────

export interface AgentSessionHandle {
	/** Send a prompt to the agent and wait for completion */
	prompt(text: string, images?: { type: "image"; data: string; mimeType: string }[]): Promise<void>;

	/** Inject a steering message while the agent is working */
	steer(text: string): Promise<void>;

	/** Queue a follow-up after agent finishes */
	followUp(text: string): Promise<void>;

	/** Abort the current agent run */
	abort(): Promise<void>;

	/** Subscribe to streaming output events */
	onOutput(handler: AgentOutputHandler): () => void;

	/** Check if agent is currently processing */
	isBusy(): boolean;

	/** Wait for agent to become idle */
	waitForIdle(): Promise<void>;

	/** Dispose the underlying session */
	dispose(): Promise<void>;
}

// ── Factory ──────────────────────────────────────────────────────────────

export async function createAgentSessionHandle(config: GatewayConfig): Promise<AgentSessionHandle> {
	const authStorage = AuthStorage.create(config.agentDir ? `${config.agentDir}/auth.json` : undefined);
	const modelRegistry = ModelRegistry.create(authStorage);

	// Register custom LLM providers (cstcloud, ustc-llm, dashscope, etc.) before
	// createAgentSession so its model auto-detection finds them.
	if (config.customProviders && config.customProviders.length > 0) {
		for (const provider of config.customProviders) {
			modelRegistry.registerProvider(provider.name, {
				baseUrl: provider.baseUrl,
				// Support $ENV_VAR_NAME for apiKey (resolved at request time)
				apiKey: provider.apiKey,
				api: (provider.api as import("@earendil-works/pi-ai").Api) ?? "openai-completions",
				models: provider.models.map((m) => ({
					id: m.id,
					name: m.name,
					reasoning: m.reasoning,
					input: m.input,
					cost: m.cost,
					contextWindow: m.contextWindow,
					maxTokens: m.maxTokens,
				})),
			});
		}
	}

	// Apply API key override (e.g. for a default/bundled provider)
	if (config.apiKey && config.model?.provider) {
		authStorage.setRuntimeApiKey(config.model.provider, config.apiKey);
	}

	const { session } = await createAgentSession({
		sessionManager: SessionManager.inMemory(config.cwd ?? process.cwd()),
		authStorage,
		modelRegistry,
		tools: config.tools,
		noTools: config.noBuiltinTools ? "builtin" : undefined,
		cwd: config.cwd,
		agentDir: config.agentDir,
	});

	// Apply model override
	if (config.model?.provider && config.model?.model) {
		const models = modelRegistry.getAvailable();
		const model = models.find((m) => m.provider === config.model!.provider && m.id === config.model!.model);
		if (model) {
			await session.setModel(model);
		} else {
			const availableProviders = [...new Set(models.map((m) => m.provider))];
			throw new Error(
				`Model not found: ${config.model.provider}/${config.model.model}. ` +
					`Available providers: ${availableProviders.join(", ")}. ` +
					`Total available models: ${models.length}`,
			);
		}
	}

	return wrapAgentSession(session);
}

// ── Internal wrapper ─────────────────────────────────────────────────────

function wrapAgentSession(session: Awaited<ReturnType<typeof createAgentSession>>["session"]): AgentSessionHandle {
	const outputHandlers: Set<AgentOutputHandler> = new Set();

	// Subscribe to all agent events and convert to AgentOutputEvent
	const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
		for (const handler of outputHandlers) {
			convertAndDispatch(event, handler);
		}
	});

	return {
		async prompt(text, images) {
			await session.prompt(text, { images });
		},

		async steer(text) {
			await session.steer(text);
		},

		async followUp(text) {
			await session.followUp(text);
		},

		async abort() {
			await session.abort();
		},

		onOutput(handler) {
			outputHandlers.add(handler);
			return () => outputHandlers.delete(handler);
		},

		isBusy() {
			return session.isStreaming;
		},

		async waitForIdle() {
			await session.agent.waitForIdle();
		},

		async dispose() {
			unsubscribe();
			outputHandlers.clear();
			await session.dispose();
		},
	};
}

// ── Event conversion ─────────────────────────────────────────────────────

function convertAndDispatch(event: AgentSessionEvent, handler: AgentOutputHandler): void {
	switch (event.type) {
		case "message_update": {
			const e = event.assistantMessageEvent;
			switch (e.type) {
				case "text_delta":
					handler({ type: "text_delta", delta: e.delta });
					break;
				case "thinking_delta":
					handler({ type: "thinking_delta", delta: e.delta });
					break;
			}
			break;
		}

		case "tool_execution_start":
			handler({ type: "tool_start", toolName: event.toolName });
			break;

		case "tool_execution_end":
			handler({
				type: "tool_end",
				toolName: event.toolName,
				result: event.isError ? `Error: ${String(event.result ?? "unknown")}` : "Success",
			});
			break;

		case "turn_end":
			handler({
				type: "turn_end",
				messages: event.message ? [event.message as unknown as Record<string, unknown>] : [],
			});
			break;

		case "agent_end":
			// Don't fire turn_end here — turn_end already fired before agent_end.
			break;
	}
}
