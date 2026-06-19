import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { CronConfig, FeishuConfig, GatewayConfig, HomeChannel, PlatformType } from "./types.ts";

// ── Environment variable expansion ───────────────────────────────────────

const ENV_VAR_RE = /\$([A-Z_][A-Z0-9_]*)/g;

function expandEnvVars(value: string): string {
	return value.replace(ENV_VAR_RE, (_, name) => process.env[name] ?? `\${${name}}`);
}

function expandEnvVarsDeep(obj: unknown): unknown {
	if (typeof obj === "string") {
		return expandEnvVars(obj);
	}
	if (Array.isArray(obj)) {
		return obj.map(expandEnvVarsDeep);
	}
	if (obj !== null && typeof obj === "object") {
		const result: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
			result[key] = expandEnvVarsDeep(value);
		}
		return result;
	}
	return obj;
}

// ── Loading ──────────────────────────────────────────────────────────────

export function loadGatewayConfig(path: string): GatewayConfig {
	const raw = readFileSync(resolve(path), "utf-8");
	const parsed = JSON.parse(raw) as Record<string, unknown>;
	const expanded = expandEnvVarsDeep(parsed) as Record<string, unknown>;
	const errors = validateConfig(expanded);
	if (errors.length > 0) {
		throw new Error(`Invalid gateway config:\n${errors.map((e) => `  - ${e}`).join("\n")}`);
	}
	return coerceConfig(expanded);
}

// ── Validation ───────────────────────────────────────────────────────────

function validateConfig(raw: Record<string, unknown>): string[] {
	const errors: string[] = [];

	if (!raw.platforms || typeof raw.platforms !== "object") {
		errors.push("Missing required field: platforms");
	}

	const platforms = raw.platforms as Record<string, unknown> | undefined;
	if (platforms) {
		for (const [name, platRaw] of Object.entries(platforms)) {
			if (typeof platRaw !== "object" || platRaw === null) continue;
			const plat = platRaw as Record<string, unknown>;

			if (name === "feishu") {
				if (!plat.appId) errors.push("feishu: missing appId");
				if (!plat.appSecret) errors.push("feishu: missing appSecret");
				if (!plat.domain) errors.push("feishu: missing domain");
				if (!plat.connectionMode) errors.push("feishu: missing connectionMode");
				if (plat.connectionMode === "webhook") {
					if (!plat.verificationToken)
						errors.push("feishu: missing verificationToken (required for webhook mode)");
				}
			}
		}
	}

	return errors;
}

// ── Coercion ─────────────────────────────────────────────────────────────

function coerceConfig(raw: Record<string, unknown>): GatewayConfig {
	const cron = coerceCronConfig((raw.cron as Record<string, unknown>) ?? {});
	const platforms: Record<PlatformType, Record<string, unknown>> = {};

	const rawPlatforms = (raw.platforms as Record<string, Record<string, unknown>>) ?? {};
	for (const [name, plat] of Object.entries(rawPlatforms)) {
		if (name === "feishu") {
			platforms[name] = coerceFeishuConfig(plat) as unknown as Record<string, unknown>;
		} else {
			platforms[name] = plat;
		}
	}

	return {
		cron,
		platforms,
		model: raw.model as GatewayConfig["model"] | undefined,
		apiKey: raw.apiKey as string | undefined,
		cwd: raw.cwd as string | undefined,
		agentDir: raw.agentDir as string | undefined,
		noBuiltinTools: raw.noBuiltinTools as boolean | undefined,
		tools: raw.tools as string[] | undefined,
	};
}

function coerceCronConfig(raw: Record<string, unknown>): CronConfig {
	const homeChannel = raw.homeChannel as HomeChannel | undefined;
	return {
		enabled: raw.enabled !== false,
		jobsDir: (raw.jobsDir as string) ?? "~/.pi/agent/gateway/cron/jobs",
		outputDir: (raw.outputDir as string) ?? "~/.pi/agent/gateway/cron/output",
		homeChannel: homeChannel && homeChannel.platform && homeChannel.target ? homeChannel : undefined,
		tickIntervalMs: (raw.tickIntervalMs as number) ?? 60000,
		maxConcurrency: (raw.maxConcurrency as number) ?? 1,
	};
}

export function coerceFeishuConfig(raw: Record<string, unknown>): FeishuConfig {
	return {
		appId: raw.appId as string,
		appSecret: raw.appSecret as string,
		domain: (raw.domain as "feishu" | "lark") ?? "feishu",
		connectionMode: (raw.connectionMode as "websocket" | "webhook") ?? "websocket",
		encryptKey: raw.encryptKey as string | undefined,
		verificationToken: raw.verificationToken as string | undefined,
		webhookHost: (raw.webhookHost as string) ?? "127.0.0.1",
		webhookPort: (raw.webhookPort as number) ?? 8765,
		webhookPath: (raw.webhookPath as string) ?? "/feishu/webhook",
		allowedUsers: (raw.allowedUsers as string[]) ?? [],
		groupPolicy: (raw.groupPolicy as "open" | "allowlist" | "disabled") ?? "open",
		requireMention: raw.requireMention !== false,
		dedupCacheSize: (raw.dedupCacheSize as number) ?? 2048,
		textBatchDelay: raw.textBatchDelay as number | undefined,
		maxMessageLength: (raw.maxMessageLength as number) ?? 8000,
	};
}
