import { isDeepStrictEqual } from "node:util";
import { resolveProviderAndModel } from "../../lib/agent";
import type { AgyPermissionResult } from "../../lib/agent/agy/agy-permission-runtime";
import { isAgyModel } from "../../lib/agent/agy/agy-provider";
import { LOCAL_DEVICE_ID } from "../../lib/agent/execution/backend";
import { buildDangerReflectionPrompt, runReflectionLoop } from "../../lib/agent/loop";
import { freezeToolExecution } from "../../lib/agent/tool-executor";
import {
	DANGER_REFLECTION_TOOLS,
	dangerCancelTool,
	dangerConfirmTool,
} from "../../lib/agent/tools/danger-reflection";
import type { AgentConfig, AgentToolUse, PermissionResult } from "../../lib/agent/types";
import {
	broadcastDangerReflectionProgress,
	stopDangerReflectionLoop,
} from "../narrator-permission";
import { pendingDangerReflections } from "../narrator-session-state";

export function assertAntigravityWorkspace(config: AgentConfig): void {
	config.assertWorkspaceCurrent?.();
	if (
		config.allowLocalExecution === false ||
		(config.defaultDeviceId && config.defaultDeviceId !== LOCAL_DEVICE_ID) ||
		(config.workspaceContext && config.workspaceContext.deviceId !== LOCAL_DEVICE_ID)
	)
		throw new Error("Antigravity 只能在已授权的本机工作区执行");
}

export function createAntigravityPermissionResolver(
	config: AgentConfig,
	selectedModel?: string,
): AgyPermissionResult {
	return async ({
		toolName,
		toolUseId,
		input,
		binding,
		locations,
		shellType,
		searchToolName,
		signal,
	}) => {
		signal.throwIfAborted();
		assertAntigravityWorkspace(config);
		await config.runtimeAuthorizationGuard?.();
		if (
			new Set(config.disabledTools).has(toolName) ||
			(config.allowedTools && !new Set(config.allowedTools).has(toolName))
		) {
			return { allow: false, message: "当前会话不允许此工具" };
		}
		const toolUse = { toolUseId, name: toolName, input };
		const frozen = await freezeToolExecution(toolUse, {
			...config,
			signal,
			toolExecutionBindings: new WeakMap([[toolUse, binding]]),
		});
		if (
			!frozen ||
			frozen.target.deviceId !== LOCAL_DEVICE_ID ||
			frozen.target.pathFlavor === "spec"
		) {
			return { allow: false, message: "无法核验 Antigravity 的本机执行目标" };
		}
		const { target, backend, plan } = frozen;
		if (
			toolName !== "Bash" &&
			locations.some((location) => {
				const path = backend.paths.resolve(target.cwd, location);
				return ![target.lexicalPath, target.canonicalPath].some(
					(candidate) => candidate && backend.paths.equals(candidate, path),
				);
			})
		)
			return { allow: false, message: "Antigravity 报告的文件位置与审批目标不一致" };
		let outcome = await config.permissionHandler(toolName, input, toolUseId, {
			signal,
			toolCallBinding: binding,
			executionBackend: backend,
			executionTarget: target,
			executionPlan: plan,
			executionShellType: shellType,
			additionalDangerToolName: searchToolName,
		});
		if (outcome.behavior === "dangerReflection") {
			outcome = await resolveAntigravityReflection(
				{ ...config, signal },
				outcome,
				toolUse,
				selectedModel,
			);
		}
		if (outcome.behavior !== "allow")
			return { allow: false, message: outcome.behavior === "deny" ? outcome.message : undefined };
		if (outcome.updatedInput && !isDeepStrictEqual(outcome.updatedInput, input)) {
			return { allow: false, message: "ACP 只能批准原始参数，不能执行 NF 改写后的调用" };
		}
		signal.throwIfAborted();
		assertAntigravityWorkspace(config);
		await config.runtimeAuthorizationGuard?.();
		const claimed = await config.onToolExecutionStarting?.(toolUseId, binding, Date.now());
		if (!claimed) return { allow: false, message: "缺少最终执行授权" };
		const ticket = await config.onToolExecutionFinalAuthorization?.({
			toolUse,
			binding: claimed,
			approvedPermission: outcome,
			effectiveInput: input,
			executionBackend: backend,
			executionTarget: target,
			executionPlan: plan,
			executionShellType: shellType,
		});
		if (!ticket) return { allow: false, message: "缺少最终执行授权" };
		ticket.assertStillCurrent();
		assertAntigravityWorkspace(config);
		signal.throwIfAborted();
		return { allow: true };
	};
}

async function resolveAntigravityReflection(
	config: AgentConfig,
	pause: Extract<PermissionResult, { behavior: "dangerReflection" }>,
	toolUse: AgentToolUse,
	selectedModel?: string,
): Promise<PermissionResult> {
	const { requestId } = pause;
	const pending = pendingDangerReflections.get(requestId);
	if (!pending || pending.reflectionStoppedByUser) return pause.decision;

	const reflection = compatibleReflectionModel(selectedModel);
	if (reflection) {
		const abort = new AbortController();
		pending.reflectionAbortController = abort;
		const locale = config.locale === "zh-CN" ? "zh-CN" : "en";
		const prompt = buildDangerReflectionPrompt(pause, toolUse.name, pause.input, locale);
		const result = runReflectionLoop({
			parentConfig: {
				...config,
				provider: reflection.provider,
				model: reflection.model,
				systemPrompt: undefined,
				reasoningEffort: undefined,
			},
			rows: [],
			prompt: `${prompt}\n\n${locale === "zh-CN" ? "仅接受决策工具调用，文本决策不会生效。" : "Only decision tool calls are accepted; text decisions have no effect."}`,
			reflectionLoop: {
				allowedTools: [...DANGER_REFLECTION_TOOLS],
				context: {
					kind: "dangerReflection",
					requestId,
					toolUseId: toolUse.toolUseId,
					data: { toolName: toolUse.name, fingerprint: pause.fingerprint },
				},
			},
			abortController: abort,
			onProgress: (snapshot) => broadcastDangerReflectionProgress(requestId, snapshot),
		});
		const decision = await Promise.race([
			pause.decision.finally(() => abort.abort()),
			result.then(
				() => undefined,
				() => undefined,
			),
		]);
		if (decision) return decision;
	}
	if (pendingDangerReflections.get(requestId) === pending && !pending.reflectionStoppedByUser) {
		await stopDangerReflectionLoop(
			requestId,
			reflection
				? "反思模型未通过决策工具作出决定，请人工审批"
				: "未配置可用的 Antigravity 反思模型，请人工审批",
		);
	}
	return pause.decision;
}

function compatibleReflectionModel(model?: string) {
	if (!model || isAgyModel(model)) return undefined;
	try {
		const resolved = resolveProviderAndModel(model);
		if (isAgyModel(resolved.model) || resolved.model !== model) return undefined;
		return resolved.adapter.formatTools([dangerConfirmTool, dangerCancelTool]).length > 0
			? resolved
			: undefined;
	} catch {
		return undefined;
	}
}
