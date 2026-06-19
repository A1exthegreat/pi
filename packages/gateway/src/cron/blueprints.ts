import type { AutomationBlueprint, BlueprintSlot } from "../types.ts";

// ── Weekday presets ──────────────────────────────────────────────────────

export const WEEKDAY_PRESETS: Record<string, string> = {
	everyday: "*",
	weekdays: "1-5",
	weekends: "0,6",
};

// ── Built-in blueprints ──────────────────────────────────────────────────

export const CATALOG: AutomationBlueprint[] = [
	{
		key: "daily-summary",
		title: "每日摘要",
		description: "每天早上生成工作摘要，包括当日计划和昨日回顾",
		category: "productivity",
		scheduleTemplate: "{minute} {hour} * * {dow}",
		promptTemplate:
			"请根据我们最近的对话记录，生成今天的工作摘要：\n1. 回顾昨天完成的事情\n2. 列出今天最重要的 3 件事\n3. 需要处理的待办事项",
		slots: [
			{
				name: "hour",
				type: "time",
				label: "触发时间",
				default: "9",
			},
			{
				name: "minute",
				type: "enum",
				label: "分钟",
				default: "0",
				options: ["0", "15", "30", "45"],
			},
			{
				name: "dow",
				type: "weekdays",
				label: "重复日",
				default: "weekdays",
			},
		],
		deliverDefault: "origin",
		skills: [],
		tags: ["daily", "summary"],
	},

	{
		key: "pr-review",
		title: "GitHub PR 审查",
		description: "自动检查并审查新提交的 Pull Request",
		category: "development",
		scheduleTemplate: "{minute} */{hours} * * {dow}",
		promptTemplate:
			"请检查近期需要审查的 Pull Request：\n1. 运行 git fetch 更新远程分支\n2. 查看新增的 PR\n3. 对每个 PR 进行代码审查，关注逻辑正确性和安全性",
		slots: [
			{
				name: "hours",
				type: "enum",
				label: "检查频率（小时）",
				default: "2",
				options: ["1", "2", "4", "6"],
			},
			{
				name: "minute",
				type: "enum",
				label: "触发分钟",
				default: "0",
				options: ["0", "15", "30", "45"],
			},
			{
				name: "dow",
				type: "weekdays",
				label: "重复日",
				default: "weekdays",
			},
		],
		deliverDefault: "origin",
		skills: ["software-development/requesting-code-review"],
		tags: ["development", "github", "pr"],
	},

	{
		key: "health-check",
		title: "系统健康检查",
		description: "定期检查服务器状态、磁盘空间、运行中的服务",
		category: "devops",
		scheduleTemplate: "{minute} */{hours} * * *",
		promptTemplate:
			"请执行系统健康检查：\n1. 检查磁盘空间 (df -h)\n2. 检查内存使用 (free -h)\n3. 检查重要服务是否运行\n4. 如有异常，报告具体情况",
		slots: [
			{
				name: "hours",
				type: "enum",
				label: "检查间隔（小时）",
				default: "4",
				options: ["1", "2", "4", "6", "12", "24"],
			},
			{
				name: "minute",
				type: "enum",
				label: "触发分钟",
				default: "0",
				options: ["0", "15", "30", "45"],
			},
		],
		deliverDefault: "origin",
		skills: [],
		tags: ["devops", "monitoring"],
	},

	{
		key: "custom-schedule",
		title: "自定义定时任务",
		description: "按指定 cron 表达式执行自定义指令",
		category: "general",
		scheduleTemplate: "{schedule}",
		promptTemplate: "{prompt}",
		slots: [
			{
				name: "schedule",
				type: "text",
				label: "Cron 表达式",
				default: "0 9 * * 1-5",
				help: "例如: 0 9 * * 1-5 (工作日早9点), */30 * * * * (每30分钟)",
			},
			{
				name: "prompt",
				type: "text",
				label: "执行指令",
				default: "",
			},
		],
		deliverDefault: "origin",
		skills: [],
		tags: ["custom"],
	},
];

// ── Public API ───────────────────────────────────────────────────────────

export function getBlueprint(key: string): AutomationBlueprint | undefined {
	return CATALOG.find((b) => b.key === key);
}

export function listBlueprints(): AutomationBlueprint[] {
	return [...CATALOG];
}

export function listByCategory(category: string): AutomationBlueprint[] {
	return CATALOG.filter((b) => b.category === category);
}

// ── Fill blueprint ──────────────────────────────────────────────────────

export class BlueprintFillError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "BlueprintFillError";
	}
}

export interface FillResult {
	schedule: string;
	prompt: string;
}

/**
 * Validate and fill a blueprint's slots, returning a complete schedule + prompt.
 */
export function fillBlueprint(blueprint: AutomationBlueprint, values: Record<string, string>): FillResult {
	const resolved: Record<string, string> = {};

	for (const slot of blueprint.slots) {
		let value = values[slot.name] ?? slot.default;
		if (value === undefined || value === "") {
			if (slot.optional) continue;
			throw new BlueprintFillError(`Missing required slot: ${slot.name} (${slot.label})`);
		}

		value = String(value);

		// Validate enum
		if (slot.type === "enum" && slot.options?.length && slot.strict !== false) {
			if (!slot.options.includes(value)) {
				throw new BlueprintFillError(
					`Invalid value "${value}" for ${slot.name}. Allowed: ${slot.options.join(", ")}`,
				);
			}
		}

		// Resolve weekdays to cron field
		if (slot.type === "weekdays") {
			value = WEEKDAY_PRESETS[value] ?? value;
		}

		// Resolve time slot: value like "9" → hour; if colon-separated like "9:30" → hour + minute
		if (slot.type === "time") {
			const parts = value.split(":");
			if (parts.length === 1) {
				// Just hour
				resolved.hour = value;
			} else if (parts.length === 2) {
				resolved.hour = parts[0];
				resolved.minute = parts[1];
			} else {
				throw new BlueprintFillError(`Invalid time value: ${value}`);
			}
			continue;
		}

		resolved[slot.name] = value;
	}

	// Fill templates
	let schedule = blueprint.scheduleTemplate;
	let prompt = blueprint.promptTemplate;

	for (const [key, value] of Object.entries(resolved)) {
		schedule = schedule.replace(new RegExp(`\\{${key}\\}`, "g"), value);
		prompt = prompt.replace(new RegExp(`\\{${key}\\}`, "g"), value);
	}

	// Verify schedule is fully resolved
	if (schedule.includes("{")) {
		throw new BlueprintFillError("Schedule template has unresolved placeholders");
	}

	return { schedule, prompt: prompt.trim() };
}

/**
 * Generate a human-readable description of a blueprint for chat/LLM display.
 */
export function blueprintToPrompt(blueprint: AutomationBlueprint): string {
	const lines: string[] = [`## ${blueprint.title}`, "", blueprint.description, "", "### 配置项"];

	for (const slot of blueprint.slots) {
		const defaultStr = slot.default !== undefined ? ` (默认: ${slot.default})` : "";
		const optionsStr = slot.options?.length ? ` 可选: ${slot.options.join(", ")}` : "";
		const helpStr = slot.help ? ` ${slot.help}` : "";
		lines.push(`- **${slot.label}**: ${slot.type}${defaultStr}${optionsStr}${helpStr}`);
	}

	lines.push("", "### 执行指令", "", blueprint.promptTemplate);
	return lines.join("\n");
}
