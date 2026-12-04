import type { ReasoningEffort } from "@shared/reasoning-effort";
import type { AgentEvent } from "../types";
import { acpConfigValues, findAcpConfigOption } from "./acp-protocol";
import { agyAccounts, isQuotaExhaustedError } from "./agy-accounts";
import type { AgyAcpClient, AgySessionState } from "./agy-client";
import { agyEventStream, AgyPromptError, type AgyPresentationEvent } from "./agy-event-source";
import { type AgyPermissionResult, agyPermissionResolver } from "./agy-permission-runtime";
import { bareAgyModel } from "./agy-provider";
import { getAgySessionManager } from "./agy-session-manager";
import type { AgyProviderSettings } from "./agy-settings";
import { toAgyThoughtLevel } from "./agy-thought-level";

export { isAgyModel } from "./agy-provider";

export interface AgyTurnContext {
	model: string;
	cwd: string;
	nfSessionId: string;
	workspace?: string;
	content: string;
	signal: AbortSignal;
	images?: Array<{ format: string; base64: string }>;
	reasoningEffort?: ReasoningEffort;
	planMode?: boolean;
	settings: AgyProviderSettings | undefined;
	resolvePermission: AgyPermissionResult;
	onPresentation?: (event: AgyPresentationEvent) => void;
}

export async function configureAgySession(
	client: Pick<AgyAcpClient, "setConfigOption">,
	session: AgySessionState,
	context: Pick<AgyTurnContext, "model" | "reasoningEffort" | "planMode" | "settings" | "signal">,
): Promise<void> {
	const choice = bareAgyModel(context.model);
	const model = choice === "default" ? context.settings?.defaultModel : choice;
	const effort = context.reasoningEffort ?? context.settings?.defaultThoughtLevel;
	const apply = async (category: string, value: string | undefined) => {
		if (!value) return;
		context.signal.throwIfAborted();
		const option = findAcpConfigOption(session.configOptions, category);
		if (!option || !acpConfigValues(option).some((entry) => entry.value === value)) {
			throw new Error(`当前 Antigravity 会话不支持 ${category} = ${value}`);
		}
		if (option.currentValue !== value) {
			await client.setConfigOption(session.sessionId, option.id, value);
			if (findAcpConfigOption(session.configOptions, category)?.currentValue !== value) {
				throw new Error(`Antigravity 没有确认 ${category} = ${value}`);
			}
		}
	};
	const mode = context.planMode ? "plan" : "default";
	const ensureMode = async () => {
		if (findAcpConfigOption(session.configOptions, "mode")) await apply("mode", mode);
		else if (session.modes?.currentModeId !== mode)
			throw new Error("Antigravity 的审批模式无法核验");
	};
	await ensureMode();
	await apply("model", model);
	await apply("thought_level", effort ? toAgyThoughtLevel(effort) : undefined);
	await ensureMode();
	context.signal.throwIfAborted();
}

export function chooseAgyReplayAction(
	session: AgySessionState,
	before: number | undefined,
	input: Pick<AgyTurnContext, "content" | "images">,
): "continue" | "resend" {
	if (before !== undefined && session.replayedUserTurns === before) return "resend";
	if (
		before !== undefined &&
		session.replayedUserTurns === before + 1 &&
		!input.images?.length &&
		!session.lastReplayedUserHasImages &&
		session.lastReplayedUserText !== undefined &&
		session.lastReplayedUserText.trim() === input.content.trim()
	)
		return "continue";
	throw new Error(
		"已切换 Antigravity 账号，但无法确认上游是否保存了失败的输入；请检查会话并手动继续",
	);
}
interface AgyTurnDependencies {
	getManager: typeof getAgySessionManager;
	accounts: Pick<typeof agyAccounts, "state" | "captureCurrent" | "switchTo">;
	platform: NodeJS.Platform;
}

export async function* agyTurnEventStream(
	context: AgyTurnContext,
	dependencies: AgyTurnDependencies = {
		getManager: getAgySessionManager,
		accounts: agyAccounts,
		platform: process.platform,
	},
): AsyncGenerator<AgentEvent> {
	const { accounts, platform } = dependencies;
	try {
		context.signal.throwIfAborted();
		if (!context.content.trim() && !context.images?.length) {
			throw new Error("没有可发送给 Antigravity 的本轮输入");
		}
		const manager = dependencies.getManager(context.settings);
		if (!manager.isAvailable()) throw new Error("Antigravity 未安装或已停用，请检查供应商配置");
		const tried = new Set<string>();
		const accountSwitchEnabled =
			platform === "win32" && context.settings?.autoSwitchAccount === true;
		let mayResume = false;
		let switched = false;
		let previous:
			| { before: number | undefined; input: Pick<AgyTurnContext, "content" | "images"> }
			| undefined;
		const continuation = "继续处理刚才的用户请求。";
		for (;;) {
			const release = manager.acquireTurn(context.nfSessionId, context.signal);
			try {
				const { client, session } = await manager.bind(
					context.nfSessionId,
					context.cwd,
					context.workspace,
				);
				if (switched && !mayResume) {
					throw new Error(
						"Antigravity 已切换账号并恢复原会话；本轮已产生输出或工具调用，未自动重做，请手动继续",
					);
				}
				await configureAgySession(client, session, context);
				const input =
					switched && previous
						? chooseAgyReplayAction(session, previous.before, previous.input) === "continue"
							? { content: continuation }
							: previous.input
						: { content: context.content, images: context.images };
				previous = { before: session.promptHistoryCount, input };
				yield* agyEventStream({
					client,
					session,
					content: input.content,
					images: input.images?.map(({ format, base64 }) => ({
						mimeType: format.includes("/") ? format : `image/${format}`,
						data: base64,
					})),
					signal: context.signal,
					decidePermission: (params, receipt) =>
						agyPermissionResolver({
							params,
							receipt,
							resolve: context.resolvePermission,
							platform,
						}),
					onPresentation: context.onPresentation,
					onUnknownTool: (name) => manager.recordUnknownTool(name),
				});
				return;
			} catch (error) {
				if (!(error instanceof AgyPromptError && isQuotaExhaustedError(error.cause))) throw error;
				mayResume = error.retrySafe;
				if (!accountSwitchEnabled || tried.size >= 8) throw error;
			} finally {
				release();
			}
			const state = await accounts.state();
			if (state.switchIncomplete || state.accounts.length < 2) {
				throw new Error("Antigravity 额度已耗尽，没有可用的自动换号目标");
			}
			await manager.changeAccount(async () => {
				const current = await accounts.captureCurrent();
				if (current) tried.add(current.id);
				const index = await accounts.state();
				const target =
					!index.switchIncomplete && index.accounts.find((account) => !tried.has(account.id));
				if (!target) throw new Error("Antigravity 额度已耗尽，没有其他未尝试的账号");
				tried.add(target.id);
				await accounts.switchTo(target.id);
			}, context.signal);
			switched = true;
		}
	} catch (error) {
		yield {
			type: "error",
			message: context.signal.aborted
				? "Aborted"
				: error instanceof Error
					? error.message
					: "Antigravity 执行失败",
		};
	}
}
