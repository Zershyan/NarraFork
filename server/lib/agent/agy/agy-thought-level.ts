/**
 * NF `ReasoningEffort` → `agy` `thought_level` 的映射。
 *
 * 设计文档 §4 的决策：`agy` 的模型（8 个）与思考档位（4 档）是**两个独立的
 * `configOptions`**，不展开成 32 个组合。NF 的 `ReasoningEffort` 语义与
 * `thought_level` 一一对应。
 */

import type { ReasoningEffort } from "@shared/reasoning-effort";

export type AgyThoughtLevel = "low" | "medium" | "high" | "xhigh";

/**
 * 映射表（设计文档 §4）。
 *
 * `"none"` 落到最低档而不是关闭——`agy` 没有「不思考」这一档，最低是 low。
 * `"max"` 落到最高档，`agy` 没有比 xhigh 更高的。
 */
const EFFORT_TO_LEVEL: Record<ReasoningEffort, AgyThoughtLevel> = {
	none: "low",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "xhigh",
};

/** `agy` 没有对应档位时回落到会话默认值，而不是猜一个。 */
export function toAgyThoughtLevel(
	effort: ReasoningEffort | undefined,
	fallback: AgyThoughtLevel = "medium",
): AgyThoughtLevel {
	if (!effort) return fallback;
	return EFFORT_TO_LEVEL[effort] ?? fallback;
}

/** `agy` 报出的档位转回 NF 语义，用于界面显示当前状态。 */
export function fromAgyThoughtLevel(level: string | undefined): ReasoningEffort | undefined {
	switch (level) {
		case "low":
			return "low";
		case "medium":
			return "medium";
		case "high":
			return "high";
		case "xhigh":
			return "xhigh";
		default:
			return undefined;
	}
}
