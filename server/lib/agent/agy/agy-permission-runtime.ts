import { logger } from "../../logger";
import type { AcpRequestPermissionParams } from "./acp-protocol";
import type { AgyPermissionDecision } from "./agy-client";
import type { AgyPermissionReceipt } from "./agy-event-source";
import { detectAgySearchCommand, mapAgyTool } from "./tool-mapping";

export type AgyPermissionResult = (
	subject: AgyPermissionReceipt & {
		toolName: string;
		locations: string[];
		shellType?: "powershell";
		searchToolName?: "Grep" | "Glob";
	},
) => Promise<{ allow: boolean; message?: string }>;

export async function agyPermissionResolver(options: {
	params: AcpRequestPermissionParams;
	receipt: AgyPermissionReceipt;
	resolve: AgyPermissionResult;
	platform?: NodeJS.Platform;
}): Promise<AgyPermissionDecision> {
	const { params, receipt, resolve } = options;
	const call = params.toolCall;
	if (receipt.signal.aborted) return { allow: false, cancelled: true };
	const raw = call.rawInput;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return { allow: false, reason: "缺少可核验的 Antigravity 工具参数" };
	}
	const { recognized, nfToolName: toolName, input } = mapAgyTool(call.name ?? "", raw);
	if (!recognized) return { allow: false, reason: "无法将此 Antigravity 工具映射到 NF 权限" };
	if (Object.entries(input).some(([key, value]) => receipt.input[key] !== value)) {
		return { allow: false, reason: "工具参数与已显示的审批卡不一致" };
	}
	const command =
		toolName === "Bash" && typeof input.command === "string" ? input.command.trim() : "";
	if (toolName === "Bash" ? !command : !input.file_path) {
		return { allow: false, reason: "Antigravity 工具缺少命令或路径" };
	}
	if (
		(toolName === "Write" && typeof input.content !== "string") ||
		(toolName === "Edit" &&
			(typeof input.old_string !== "string" || typeof input.new_string !== "string"))
	) {
		return { allow: false, reason: "Antigravity 没有提供完整的写入参数" };
	}
	if (command && (options.platform ?? process.platform) !== "win32") {
		return { allow: false, reason: "当前平台的 Antigravity 执行 shell 尚未验证" };
	}
	try {
		const verdict = await resolve({
			...receipt,
			toolName,
			locations: Array.isArray(call.locations)
				? call.locations.flatMap((location) =>
						typeof location?.path === "string" ? [location.path] : [],
					)
				: [],
			shellType: command ? "powershell" : undefined,
			searchToolName: command ? (detectAgySearchCommand(command) ?? undefined) : undefined,
		});
		return receipt.signal.aborted
			? { allow: false, cancelled: true }
			: { allow: verdict.allow, reason: verdict.message };
	} catch {
		logger.warn("Antigravity 工具审批失败", { toolName });
		return { allow: false, reason: "NF 权限校验失败" };
	}
}
