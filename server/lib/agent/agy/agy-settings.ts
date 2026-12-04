/**
 * Antigravity（`agy`）供应商设置。
 *
 * `agy` 不随 NF 打包：这里只保存「用哪个可执行文件」，运行时按需解析
 * （`agy-locate.ts`）。凭据与账号在钥匙串和 `agy-accounts.json` 里，不进设置。
 */

/** NF 模型 ID 的前缀。 */
export { ANTIGRAVITY_PROVIDER as AGY_PROVIDER_PREFIX } from "@shared/antigravity";

export interface AgyProviderSettings {
	/** 停用后从模型列表与路由中消失，但配置保留。 */
	disabled?: boolean;
	/**
	 * `agy` 可执行文件路径。
	 *
	 * 留空表示按默认安装位（`~/.local/bin/agy`）与 PATH 探测；填了就优先用它。
	 */
	executablePath?: string;
	/** 默认模型（不带前缀）；留空用 `agy` 会话给出的当前模型。 */
	defaultModel?: string;
	/** 仅用于 NF 危险反思；未选用时转人工决策。 */
	reflectionModel?: string;
	/**
	 * 额度耗尽时自动切到下一个账号并重启 `agy`（用户明确选择的行为）。
	 *
	 * 关闭后额度用尽只会报错，不静默换号。
	 */
	autoSwitchAccount?: boolean;
	/**
	 * 会话内自动使用的默认思考档位。
	 *
	 * NF 的 `ReasoningEffort` 会覆盖它（映射见 `agy-thought-level.ts`）。
	 */
	defaultThoughtLevel?: "low" | "medium" | "high" | "xhigh";
}
