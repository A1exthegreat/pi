import { describe, expect, it } from "vitest";
import {
	BlueprintFillError,
	blueprintToPrompt,
	fillBlueprint,
	getBlueprint,
	listBlueprints,
} from "../src/cron/blueprints.ts";

describe("blueprint catalog", () => {
	it("should list all blueprints", () => {
		const blueprints = listBlueprints();
		expect(blueprints.length).toBeGreaterThan(0);
		expect(blueprints.find((b) => b.key === "daily-summary")).toBeDefined();
		expect(blueprints.find((b) => b.key === "custom-schedule")).toBeDefined();
	});

	it("should get blueprint by key", () => {
		const bp = getBlueprint("daily-summary");
		expect(bp).toBeDefined();
		expect(bp?.title).toBe("每日摘要");
	});

	it("should fill daily-summary blueprint", () => {
		const bp = getBlueprint("daily-summary")!;
		const result = fillBlueprint(bp, {
			hour: "9",
			minute: "30",
			dow: "weekdays",
		});

		expect(result.schedule).toBe("30 9 * * 1-5");
		expect(result.prompt).toContain("工作摘要");
	});

	it("should fill custom-schedule blueprint", () => {
		const bp = getBlueprint("custom-schedule")!;
		const result = fillBlueprint(bp, {
			schedule: "*/30 * * * *",
			prompt: "Check system status",
		});

		expect(result.schedule).toBe("*/30 * * * *");
		expect(result.prompt).toBe("Check system status");
	});

	it("should throw on missing required slot", () => {
		const bp = getBlueprint("custom-schedule")!;
		// prompt slot has no default and is not optional
		expect(() => fillBlueprint(bp, { schedule: "0 * * * *" })).toThrow(BlueprintFillError);
	});

	it("should throw on invalid enum value", () => {
		const bp = getBlueprint("daily-summary")!;
		expect(() => fillBlueprint(bp, { hour: "9", minute: "99", dow: "weekdays" })).toThrow(BlueprintFillError);
	});

	it("should resolve everyday preset", () => {
		const bp = getBlueprint("daily-summary")!;
		const result = fillBlueprint(bp, {
			hour: "8",
			minute: "0",
			dow: "everyday",
		});

		expect(result.schedule).toBe("0 8 * * *");
	});
});

describe("blueprintToPrompt", () => {
	it("should generate human-readable description", () => {
		const bp = getBlueprint("daily-summary")!;
		const desc = blueprintToPrompt(bp);

		expect(desc).toContain("每日摘要");
		expect(desc).toContain("触发时间");
		expect(desc).toContain("重复日");
	});
});
