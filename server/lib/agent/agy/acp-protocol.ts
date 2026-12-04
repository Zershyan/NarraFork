/**
 * Agent Client Protocol（ACP）v1 的线上类型。
 *
 * 只声明 `agy acp` 实际收发的字段（实测 1.5.22）。ACP 规范允许服务端扩展，
 * 因此所有嵌套结构都保留 `_meta`，未知 `sessionUpdate` 由消费者忽略而不是报错。
 * 详见 .narrafork/ANTIGRAVITY_ACP_DESIGN.md §3。
 */

/** JSON-RPC 2.0 请求/通知的信封。 */
export interface AcpEnvelope {
	jsonrpc: "2.0";
	id?: number | string | null;
	method?: string;
	params?: unknown;
	result?: unknown;
	error?: { code: number; message: string; data?: unknown };
}

export interface AcpInitializeResult {
	protocolVersion?: number;
	agentCapabilities?: {
		loadSession?: boolean;
		promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
		sessionCapabilities?: {
			resume?: Record<string, unknown>;
			close?: Record<string, unknown>;
			load?: Record<string, unknown>;
			list?: Record<string, unknown>;
			additionalDirectories?: Record<string, unknown>;
		};
		auth?: { logout?: Record<string, unknown> };
		_meta?: Record<string, unknown>;
	};
	agentInfo?: { name?: string; version?: string };
	authMethods?: Array<{ id: string; name?: string; description?: string }>;
}

/** `configOptions` 的一项：模型、思考档位与模式都走这里。 */
export interface AcpConfigOption {
	id: string;
	category?: string;
	type?: string;
	currentValue?: string;
	options?: AcpConfigChoice[];
	_meta?: Record<string, unknown>;
}

export type AcpConfigValue = { value: string; name?: string; description?: string };
export type AcpConfigChoice = AcpConfigValue | { group: string; options: AcpConfigValue[] };

export function acpConfigValues(option?: AcpConfigOption): AcpConfigValue[] {
	if (!Array.isArray(option?.options)) return [];
	return option.options.slice(0, 256).flatMap((choice) => {
		if (!choice || typeof choice !== "object") return [];
		if ("options" in choice)
			return Array.isArray(choice.options)
				? choice.options.slice(0, 256).filter((entry) => typeof entry?.value === "string")
				: [];
		return typeof choice.value === "string" ? [choice] : [];
	});
}

export function findAcpConfigOption(options: readonly AcpConfigOption[], category: string) {
	return (
		options.find((option) => option?.category === category && typeof option.id === "string") ??
		options.find((option) => option?.id === category)
	);
}

export interface AcpSessionNewResult {
	sessionId: string;
	models?: {
		availableModels?: Array<{ modelId: string; name?: string; description?: string }>;
		currentModelId?: string;
	};
	modes?: {
		currentModeId?: string;
		availableModes?: Array<{ id: string; name?: string; description?: string }>;
	};
	configOptions?: AcpConfigOption[];
	_meta?: Record<string, unknown>;
}

/** `session/prompt` 的结束原因。 */
export interface AcpPromptResult {
	stopReason?: string;
	_meta?: Record<string, unknown>;
}

export type AcpContentBlock =
	| { type: "text"; text: string }
	| { type: "image"; mimeType: string; data: string }
	| { type: "resource_link"; uri?: string; name?: string }
	| { type: "resource"; resource?: unknown };

/** `tool_call` / `tool_call_update` 里的工具状态。 */
export interface AcpToolCall {
	toolCallId: string;
	name?: string;
	kind?: string;
	title?: string;
	status?: "pending" | "in_progress" | "completed" | "failed" | string;
	rawInput?: Record<string, unknown>;
	rawOutput?: unknown;
	locations?: Array<{ path?: string; line?: number }>;
	content?: Array<Record<string, unknown>>;
	_meta?: Record<string, unknown>;
}

/** `session/update` 通知的 `update` 载荷。 */
export interface AcpSessionUpdate {
	sessionUpdate: string;
	content?: AcpContentBlock | AcpToolCall["content"];
	toolCall?: AcpToolCall;
	toolCallId?: string;
	messageId?: string;
	text?: string;
	title?: string;
	description?: string;
	updatedAt?: string;
	status?: string;
	entries?: unknown;
	availableCommands?: unknown;
	currentModeId?: string;
	currentMode?: { id?: string };
	configOptions?: AcpConfigOption[];
	used?: number;
	size?: number;
	cost?: unknown;
	_meta?: Record<string, unknown>;
	[key: string]: unknown;
}

export interface AcpSessionNotification {
	sessionId: string;
	update: AcpSessionUpdate;
	_meta?: Record<string, unknown>;
}

export interface AcpPermissionOption {
	optionId: string;
	name?: string;
	kind?: string;
}

/**
 * `session/request_permission` 的参数。
 *
 * 这是 NF 唯一能在工具执行前介入的通道（实测 `toolCall.status === "pending"`
 * 表示尚未执行）。
 */
export interface AcpRequestPermissionParams {
	sessionId: string;
	toolCall: AcpToolCall;
	options?: AcpPermissionOption[];
	_meta?: Record<string, unknown>;
}

export interface AcpPermissionOutcome {
	outcome:
		| { outcome: "selected"; optionId: string }
		| { outcome: "cancelled" }
		| Record<string, unknown>;
}

/** 客户端在 `initialize` 里声明的能力。 */
export interface AcpClientCapabilities {
	fs?: { readTextFile?: boolean; writeTextFile?: boolean };
	terminal?: boolean;
	_meta?: Record<string, unknown>;
}
