import { logger } from "../../logger";
import type {
	AcpConfigOption,
	AcpInitializeResult,
	AcpPermissionOutcome,
	AcpPromptResult,
	AcpRequestPermissionParams,
	AcpSessionNewResult,
	AcpSessionNotification,
	AcpSessionUpdate,
	AcpToolCall,
} from "./acp-protocol";
import { AgyTransport } from "./acp-transport";

export interface AgyPermissionDecision {
	allow: boolean;
	cancelled?: boolean;
	reason?: string;
}

export interface AgySessionState {
	sessionId: string;
	models?: AcpSessionNewResult["models"];
	modes?: AcpSessionNewResult["modes"];
	configOptions: AcpConfigOption[];
	lastReplayedUserText?: string;
	lastReplayedUserHasImages?: boolean;
	replayedUserTurns?: number;
	promptHistoryCount?: number;
	tier?: { name?: string; id?: string };
}

export type AgySessionEvent =
	| { type: "text" | "thought"; text: string; messageId?: string }
	| { type: "tool_call" | "tool_call_update"; toolCall: AcpToolCall }
	| { type: "usage"; used?: number; size?: number; cost?: unknown }
	| { type: "plan" | "mode" | "subagent" | "compaction"; update: AcpSessionUpdate }
	| { type: "config"; configOptions: AcpConfigOption[] }
	| { type: "notice"; text: string }
	| { type: "unknown"; sessionUpdate: string };

export type AgyPermissionDispatcher = (
	sessionId: string,
	params: AcpRequestPermissionParams,
) => Promise<AgyPermissionDecision>;

interface ReplayState {
	userText?: string;
	userMessageId?: string;
	userHasImages?: boolean;
	userTurns: number;
	inUser: boolean;
}

export interface AgyClientOptions {
	executable: string;
	cwd?: string;
	permissionDispatcher?: AgyPermissionDispatcher;
}

export class AgyProtocolVersionError extends Error {
	constructor() {
		super("Antigravity 返回了不兼容的 ACP 协议版本");
		this.name = "AgyProtocolVersionError";
	}
}

export class AgyAcpClient {
	private readonly transport: AgyTransport;
	private initialized?: AcpInitializeResult;
	private initializing?: Promise<AcpInitializeResult>;
	private readonly sessions = new Map<string, AgySessionState>();
	private readonly replaying = new Map<string, ReplayState>();
	private readonly sessionListeners = new Map<string, Set<(event: AgySessionEvent) => void>>();
	private readonly sessionDispatchers = new Map<string, AgyPermissionDispatcher>();

	constructor(
		private readonly options: AgyClientOptions,
		transport = new AgyTransport({
			executable: options.executable,
			args: ["acp"],
			cwd: options.cwd,
		}),
	) {
		this.transport = transport;
		this.transport.onNotification((method, params) => this.handleNotification(method, params));
		this.transport.onRequest((method, params) => this.handleRequest(method, params));
	}

	get alive(): boolean {
		return this.transport.alive;
	}

	async initialize(): Promise<AcpInitializeResult> {
		if (this.initialized && this.alive) return this.initialized;
		this.initializing ??= this.handshake().finally(() => {
			this.initializing = undefined;
		});
		return this.initializing;
	}

	private async handshake(): Promise<AcpInitializeResult> {
		await this.transport.start();
		const result = (await this.transport.request("initialize", {
			protocolVersion: 1,
			clientCapabilities: {
				terminal: false,
				fs: { readTextFile: false, writeTextFile: false },
				subagents: {},
				plan: {},
				session: { notices: {}, compaction: {} },
			},
		})) as AcpInitializeResult | null;
		if (!result || typeof result !== "object" || Array.isArray(result)) {
			throw new Error("Antigravity 未返回有效的 ACP 握手结果");
		}
		if (result.protocolVersion != null && result.protocolVersion !== 1) {
			throw new AgyProtocolVersionError();
		}
		this.initialized = result;
		logger.info("Antigravity ACP 已握手", { version: result.agentInfo?.version });
		return result;
	}

	get capabilities(): AcpInitializeResult["agentCapabilities"] {
		return this.initialized?.agentCapabilities;
	}

	async newSession(cwd: string): Promise<AgySessionState> {
		await this.initialize();
		const result = (await this.transport.request("session/new", {
			cwd,
			mcpServers: [],
		})) as AcpSessionNewResult | null;
		if (typeof result?.sessionId !== "string" || !result.sessionId) {
			throw new Error("Antigravity 未返回会话标识");
		}
		const session = this.rememberSession(result.sessionId, result);
		session.promptHistoryCount = 0;
		return session;
	}

	async loadSession(sessionId: string, cwd: string): Promise<AgySessionState> {
		await this.initialize();
		if (!this.capabilities?.loadSession && !this.capabilities?.sessionCapabilities?.load) {
			throw new Error("此版本的 Antigravity 不支持恢复会话");
		}
		const replay: ReplayState = { userTurns: 0, inUser: false };
		this.replaying.set(sessionId, replay);
		try {
			const result = (await this.transport.request("session/load", {
				sessionId,
				cwd,
				mcpServers: [],
			})) as Omit<AcpSessionNewResult, "sessionId"> | null;
			const session = this.rememberSession(sessionId, result);
			session.lastReplayedUserText = replay.userText;
			session.lastReplayedUserHasImages = replay.userHasImages;
			session.replayedUserTurns = replay.userTurns;
			session.promptHistoryCount = replay.userTurns;
			return session;
		} finally {
			this.replaying.delete(sessionId);
		}
	}

	private rememberSession(
		sessionId: string,
		result: Omit<AcpSessionNewResult, "sessionId"> | null,
	): AgySessionState {
		const tier = (result?._meta?.antigravity as { tier?: AgySessionState["tier"] } | undefined)
			?.tier;
		const session = {
			sessionId,
			models: result?.models,
			modes: result?.modes,
			configOptions: Array.isArray(result?.configOptions)
				? result.configOptions
				: (this.sessions.get(sessionId)?.configOptions ?? []),
			tier,
		};
		this.sessions.set(sessionId, session);
		return session;
	}

	subscribe(sessionId: string, listener: (event: AgySessionEvent) => void): () => void {
		const listeners = this.sessionListeners.get(sessionId) ?? new Set();
		listeners.add(listener);
		this.sessionListeners.set(sessionId, listeners);
		return () => {
			listeners.delete(listener);
			if (!listeners.size && this.sessionListeners.get(sessionId) === listeners) {
				this.sessionListeners.delete(sessionId);
			}
		};
	}

	async prompt(
		sessionId: string,
		text: string,
		images: Array<{ mimeType: string; data: string }> = [],
	) {
		const prompt = [
			...(text.trim() ? [{ type: "text", text }] : []),
			...images.map((image) => ({ type: "image", ...image })),
		];
		if (!prompt.length) throw new Error("没有可发送给 Antigravity 的本轮输入");
		if (images.length && !this.capabilities?.promptCapabilities?.image) {
			throw new Error("当前 Antigravity 会话不支持图片输入");
		}
		const session = this.sessions.get(sessionId);
		const previousCount = session?.promptHistoryCount;
		if (session) session.promptHistoryCount = undefined;
		const result = (await this.transport.request(
			"session/prompt",
			{ sessionId, prompt },
			0,
		)) as AcpPromptResult;
		if (session && previousCount !== undefined && result?.stopReason === "end_turn") {
			session.promptHistoryCount = previousCount + 1;
		}
		return result;
	}

	async setConfigOption(sessionId: string, configId: string, value: string): Promise<void> {
		const result = (await this.transport.request("session/set_config_option", {
			sessionId,
			configId,
			value,
		})) as { configOptions?: AcpConfigOption[] } | null;
		if (Array.isArray(result?.configOptions)) {
			const session = this.sessions.get(sessionId);
			if (session) session.configOptions = result.configOptions;
		}
	}

	async cancel(sessionId: string): Promise<void> {
		await this.transport.notification("session/cancel", { sessionId });
	}

	async closeSession(sessionId: string): Promise<void> {
		this.sessionListeners.delete(sessionId);
		this.sessionDispatchers.delete(sessionId);
		this.sessions.delete(sessionId);
		if (this.alive && this.capabilities?.sessionCapabilities?.close) {
			await this.transport.request("session/close", { sessionId });
		}
	}

	async close(): Promise<void> {
		this.sessionListeners.clear();
		this.sessionDispatchers.clear();
		this.sessions.clear();
		await this.transport.close();
	}

	setPermissionDispatcher(sessionId: string, dispatcher: AgyPermissionDispatcher): () => void {
		this.sessionDispatchers.set(sessionId, dispatcher);
		return () => {
			if (this.sessionDispatchers.get(sessionId) === dispatcher)
				this.sessionDispatchers.delete(sessionId);
		};
	}

	private handleNotification(method: string, params: unknown): void {
		if (method !== "session/update") return;
		const incoming = params as AcpSessionNotification | null;
		if (typeof incoming?.sessionId !== "string" || !incoming.update) return;
		const { sessionId, update } = incoming;
		const replay = this.replaying.get(sessionId);
		if (replay && update.sessionUpdate === "user_message_chunk") {
			const { content, messageId } = update;
			if (!replay.inUser || replay.userMessageId !== messageId) {
				replay.userTurns++;
				replay.userText = "";
				replay.userHasImages = false;
			}
			replay.inUser = true;
			replay.userMessageId = messageId;
			if (content && !Array.isArray(content)) {
				if (content.type === "text" && typeof content.text === "string")
					replay.userText = `${replay.userText ?? ""}${content.text}`.slice(0, 1_000_000);
				if (content.type === "image") replay.userHasImages = true;
			}
			return;
		}
		if (
			replay &&
			(update.sessionUpdate === "agent_message_chunk" ||
				update.sessionUpdate === "agent_thought_chunk")
		)
			replay.inUser = false;
		const event = translateAcpUpdate(update);
		if (!event) return;
		if (event.type === "config") {
			const session = this.sessions.get(sessionId);
			if (session) session.configOptions = event.configOptions;
			else if (this.replaying.has(sessionId))
				this.rememberSession(sessionId, { configOptions: event.configOptions });
		}
		if (this.replaying.has(sessionId)) return;
		for (const listener of this.sessionListeners.get(sessionId) ?? []) listener(event);
	}

	private async handleRequest(method: string, params: unknown): Promise<AcpPermissionOutcome> {
		if (method !== "session/request_permission") throw new Error("不支持的 ACP 请求");
		const request = params as AcpRequestPermissionParams | null;
		if (
			typeof request?.sessionId !== "string" ||
			typeof request.toolCall?.toolCallId !== "string"
		) {
			return { outcome: { outcome: "cancelled" } };
		}
		const dispatcher =
			this.sessionDispatchers.get(request.sessionId) ?? this.options.permissionDispatcher;
		const decision =
			dispatcher && !this.replaying.has(request.sessionId)
				? await dispatcher(request.sessionId, request)
				: { allow: false, cancelled: true };
		return acpPermissionOutcome(request, decision);
	}
}

export function acpPermissionOutcome(
	request: AcpRequestPermissionParams,
	decision: AgyPermissionDecision,
): AcpPermissionOutcome {
	const kind = decision.allow ? "allow_once" : "reject_once";
	const option =
		!decision.cancelled && Array.isArray(request.options)
			? request.options.find(
					(candidate) => candidate?.kind === kind && typeof candidate.optionId === "string",
				)
			: undefined;
	return option?.optionId
		? { outcome: { outcome: "selected", optionId: option.optionId } }
		: { outcome: { outcome: "cancelled" } };
}

export function translateAcpUpdate(update: AcpSessionUpdate): AgySessionEvent | undefined {
	switch (update.sessionUpdate) {
		case "agent_message_chunk":
		case "agent_thought_chunk": {
			const { content } = update;
			if (
				content &&
				!Array.isArray(content) &&
				content.type === "text" &&
				typeof content.text === "string"
			) {
				return {
					type: update.sessionUpdate === "agent_message_chunk" ? "text" : "thought",
					text: content.text,
					messageId: update.messageId,
				};
			}
			return;
		}
		case "tool_call":
		case "tool_call_update": {
			const call = update.toolCall ?? update;
			if (typeof call.toolCallId === "string" && call.toolCallId) {
				return { type: update.sessionUpdate, toolCall: call as AcpToolCall };
			}
			return;
		}
		case "usage_update":
			return { type: "usage", used: update.used, size: update.size, cost: update.cost };
		case "plan":
		case "plan_update":
		case "plan_removed":
			return { type: "plan", update };
		case "current_mode_update":
			return { type: "mode", update };
		case "subagent_update":
			return { type: "subagent", update };
		case "compaction_update":
			return { type: "compaction", update };
		case "config_option_update":
			return {
				type: "config",
				configOptions: Array.isArray(update.configOptions) ? update.configOptions : [],
			};
		case "notice": {
			const text = [update.title ?? update.text, update.description]
				.filter((part) => typeof part === "string" && part)
				.join("：");
			return text ? { type: "notice", text } : undefined;
		}
		default:
			return typeof update.sessionUpdate === "string"
				? { type: "unknown", sessionUpdate: update.sessionUpdate }
				: undefined;
	}
}
