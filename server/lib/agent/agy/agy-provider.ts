/**
 * `agy` 的 ProviderAdapter 与注册。
 *
 * ⚠️ 关键取舍：**`chat()` 不是这个供应商的执行通道。**
 *
 * `agy` 是完整 agent，自己调模型并执行工具；如果走 `chat()`，NF 的 loop 会把
 * `toolUses` 拿去本地执行，与 `agy` 的实际行为冲突（设计文档 §5.1 的「根本冲突」）。
 *
 * 因此执行走 `agyEventStream`（直接产出 `AgentEvent`），本适配器只承担两件事：
 * 让 `antigravity:` 前缀能被 `resolveProviderAndModel` 解析，以及提供模型清单。
 * `chat()` 显式抛错，防止有人误接回 loop。
 */

import type { BuiltHistory, DbMessage, ParsedStreamEvent } from "../provider";
import type { ProviderAdapter } from "../provider";
import { cachedAgyModels } from "./agy-models";
export { isAntigravityModel as isAgyModel } from "@shared/antigravity";

/** NF 模型 ID → `agy` 模型 ID（去掉前缀）。 */
export function bareAgyModel(model: string): string {
	const colon = model.indexOf(":");
	return colon >= 0 ? model.slice(colon + 1) : model;
}

/**
 * `agy` 的适配器。
 *
 * 只实现路由所需的成员；执行相关方法全部走显式失败，避免静默走错通道。
 */
export class AgyProvider implements ProviderAdapter {
	constructor(private readonly defaultModel?: string) {}

	/** `agy` 自己有完整工具集，不向 NF 声明的工具做任何转换。 */
	formatTools(): unknown[] {
		return [];
	}

	/**
	 * `agy` 自己维护会话上下文（`session/load` 可恢复），NF 不重放历史。
	 *
	 * 返回空历史是刻意的：把 NF 的行变换成 agy 的历史既不可能（工具名与结构不同）
	 * 也不需要（agy 侧已有完整 transcript）。
	 */
	async buildHistory(_dbMessages: DbMessage[], _model: string): Promise<BuiltHistory> {
		return { history: [] };
	}

	/** 系统提示只能追加，且由 `agy` 侧处理；NF 不注入。 */
	injectSystemPrompt(): void {}

	/** 不可达：见文件头注释。 */
	// biome-ignore lint/correctness/useYield: 必须抛出而不是静默产出空流
	async *chat(): AsyncGenerator<ParsedStreamEvent> {
		throw new Error(
			"The antigravity provider executes through the ACP event source, not ProviderAdapter.chat().",
		);
	}

	async generate(): Promise<never> {
		throw new Error("The antigravity provider does not support generate()");
	}

	async generateWithMeta(): Promise<never> {
		throw new Error("The antigravity provider does not support generateWithMeta()");
	}

	async generateWithHistory(): Promise<never> {
		throw new Error("The antigravity provider does not support generateWithHistory()");
	}

	/** 供模型列表使用：`agy` 侧给出的当前默认模型。 */
	get defaultModelId(): string | undefined {
		return this.defaultModel ?? cachedAgyModels()[0]?.id;
	}
}
