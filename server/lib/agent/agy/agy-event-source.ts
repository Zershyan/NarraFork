import { randomUUID } from "node:crypto";
import type { AntigravityActivity } from "@shared/antigravity";
import { logger } from "../../logger";
import type { AgentEvent, ContentBlock, ToolCallBinding } from "../types";
import type { AcpRequestPermissionParams, AcpToolCall } from "./acp-protocol";
import type {
	AgyAcpClient,
	AgyPermissionDecision,
	AgySessionEvent,
	AgySessionState,
} from "./agy-client";
import { mapAgyTool } from "./tool-mapping";

export type AgyPresentationEvent = Extract<
	AgySessionEvent,
	{ type: "plan" | "mode" | "subagent" | "compaction" | "usage" | "notice" }
>;

export function projectAgyActivity(
	before: AntigravityActivity,
	event: AgyPresentationEvent,
): AntigravityActivity {
	const bounded = (value: unknown, limit: number) =>
		typeof value === "string" && value ? value.slice(0, limit) : undefined;
	if (event.type === "usage") {
		const cost = event.cost as { amount?: unknown; currency?: unknown } | null;
		const unit = bounded(cost?.currency, 12);
		if (
			!unit ||
			typeof cost?.amount !== "number" ||
			!Number.isFinite(cost.amount) ||
			cost.amount < 0
		)
			return before;
		return before.cost?.amount === cost.amount && before.cost.unit === unit
			? before
			: { ...before, cost: { amount: cost.amount, unit } };
	}
	if (event.type === "notice") return before;
	const { type, update } = event;
	if (type === "plan") {
		const id = bounded(update.planId, 128) ?? "default";
		const otherPlans = (before.plans ?? []).filter((plan) => plan.id !== id);
		if (update.sessionUpdate === "plan_removed") return { ...before, plans: otherPlans };
		const plan = update.plan as { entries?: unknown } | undefined;
		const source = update.entries ?? plan?.entries;
		if (!Array.isArray(source)) return before;
		const entries = source.slice(0, 24).flatMap((entry, index) => {
			const text = bounded(entry?.content, 480);
			return text
				? [
						{
							id: bounded(entry?.id, 128) ?? `${id}:${index}`,
							text,
							status: bounded(entry?.status, 40) ?? "pending",
						},
					]
				: [];
		});
		return { ...before, plans: [...otherPlans.slice(-3), { id, entries }] };
	}
	if (type === "mode") {
		const mode = bounded(update.currentModeId ?? update.currentMode?.id, 64);
		return mode ? { ...before, mode } : before;
	}
	if (type === "subagent") {
		const id = bounded(update.sessionId, 128);
		if (!id) return before;
		const children = before.children ?? [];
		const previous = children.find((child) => child.id === id);
		const label = bounded(update.title, 180) ?? previous?.label;
		const status = bounded(update.status ?? update.state, 64) ?? previous?.status;
		return {
			...before,
			children: [...children.filter((child) => child.id !== id).slice(-15), { id, label, status }],
		};
	}
	const compaction = bounded(update.status, 64);
	return compaction ? { ...before, compaction } : before;
}

export interface AgyPermissionReceipt {
	toolUseId: string;
	binding: ToolCallBinding;
	input: Record<string, unknown>;
	signal: AbortSignal;
}

export interface AgyEventSourceOptions {
	client: AgyAcpClient;
	session: AgySessionState;
	content: string;
	images?: Array<{ mimeType: string; data: string }>;
	signal: AbortSignal;
	decidePermission: (
		params: AcpRequestPermissionParams,
		receipt: AgyPermissionReceipt,
	) => Promise<AgyPermissionDecision>;
	onPresentation?: (event: AgyPresentationEvent) => void;
	onUnknownTool?: (name: string) => void;
}

export class AgyPromptError extends Error {
	constructor(
		cause: unknown,
		readonly retrySafe: boolean,
	) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
		this.name = "AgyPromptError";
	}
}

interface StreamBlock {
	kind: "text" | "thought";
	messageId?: string;
	id: string;
	text: string;
	revision: number;
	outputIndex: number;
}

interface PendingPermission {
	type: "permission";
	params: AcpRequestPermissionParams;
	settle: (value: AgyPermissionDecision) => void;
}

type QueueItem = AgySessionEvent | PendingPermission;
interface ToolState {
	call: AcpToolCall;
	id: string;
	binding?: ToolCallBinding;
	approvalInput?: Record<string, unknown>;
	announced: boolean;
	requested: boolean;
	approved: boolean;
	settled: boolean;
	reason?: string;
}

const CANCEL_GRACE_MS = 2_000;
const MAX_TURN_CHARS = 4_000_000;
const MAX_TOOL_UPDATES = 256;
const MAX_QUEUED_ITEMS = 512;
const MAX_QUEUED_CHARS = 16_000_000;
const CANCELLED: AgyPermissionDecision = { allow: false, cancelled: true };

export async function* agyEventStream(options: AgyEventSourceOptions): AsyncGenerator<AgentEvent> {
	const {
		client,
		session: { sessionId },
		signal,
	} = options;
	if (signal.aborted) {
		yield { type: "error", message: "Aborted" };
		return;
	}
	const turn = new AbortController();
	const approvalSignal = AbortSignal.any([signal, turn.signal]);
	const queue = new EventQueue();
	const pending = new Set<PendingPermission>();
	const tools = new Map<string, ToolState>();
	let block: StreamBlock | undefined;
	let outputIndex = 0;
	const requestId = randomUUID();
	const startedAt = new Date().toISOString();
	let text = "";
	let chars = 0;
	let toolChars = 0;
	let presentationUpdates = 0;
	let replied = false;
	let sawOutput = false;
	let stopReason: string | undefined;
	let failure: unknown;
	let cancelled = false;

	const unsubscribe = client.subscribe(sessionId, (event) => queue.push(event));
	const clearDispatcher = client.setPermissionDispatcher(sessionId, (_sessionId, params) => {
		if (approvalSignal.aborted || queue.closed) return Promise.resolve(CANCELLED);
		return new Promise((settle) => {
			const item: PendingPermission = { type: "permission", params, settle };
			pending.add(item);
			queue.push(item, params);
		});
	});
	const cancel = () => {
		if (cancelled) return;
		cancelled = true;
		turn.abort();
		for (const item of pending) item.settle(CANCELLED);
		pending.clear();
		queue.close();
		if (!replied) void client.cancel(sessionId).catch(() => undefined);
	};
	signal.addEventListener("abort", cancel, { once: true });
	const prompt = Promise.resolve()
		.then(async () => {
			approvalSignal.throwIfAborted();
			return client.prompt(sessionId, options.content, options.images);
		})
		.then(
			(result) => {
				stopReason = result?.stopReason;
			},
			(error: unknown) => {
				failure = error;
			},
		)
		.finally(() => {
			replied = true;
			if (pending.size) {
				failure ??= new Error("Antigravity 在工具审批完成前结束了请求");
				cancel();
			} else queue.close();
		});

	const takeBlock = (completed = false): AgentEvent | undefined => {
		if (!block) return;
		const { kind, id, text, revision, outputIndex } = block;
		block = undefined;
		return {
			type: "block_complete",
			block: {
				type: kind === "text" ? "text" : "reasoning",
				id,
				text,
				revision,
				outputIndex,
				completed,
			},
		};
	};
	const mergeTool = (incoming: AcpToolCall): ToolState => {
		toolChars += JSON.stringify(incoming).length;
		if (toolChars > MAX_QUEUED_CHARS) throw new Error("Antigravity 本轮工具事件大小超限");
		const existing = tools.get(incoming.toolCallId);
		if (existing) {
			for (const field of [
				"name",
				"kind",
				"title",
				"status",
				"rawInput",
				"rawOutput",
				"locations",
				"content",
			] as const) {
				const value = incoming[field];
				if (value != null) Object.assign(existing.call, { [field]: value });
			}
			return existing;
		}
		if (tools.size >= MAX_TOOL_UPDATES) throw new Error("Antigravity 本轮工具数量超限");
		const state = {
			call: { ...incoming },
			id: randomUUID(),
			announced: false,
			requested: false,
			approved: false,
			settled: false,
		};
		tools.set(incoming.toolCallId, state);
		return state;
	};
	const announce = (state: ToolState): AgentEvent => {
		state.announced = true;
		const call = state.call;
		const mapped = mapAgyTool(call.name ?? "", toolInput(call));
		if (!mapped.recognized && call.name) options.onUnknownTool?.(call.name);
		const diffs = Array.isArray(call.content)
			? call.content
					.filter((part) => part?.type === "diff")
					.slice(0, 4)
					.map((part) => ({
						path: typeof part.path === "string" ? part.path.slice(0, 4096) : undefined,
						oldText: typeof part.oldText === "string" ? part.oldText.slice(0, 8192) : undefined,
						newText: typeof part.newText === "string" ? part.newText.slice(0, 8192) : undefined,
					}))
			: undefined;
		state.approvalInput = {
			...mapped.input,
			_agy: {
				executor: "provider",
				name: call.name,
				title: typeof call.title === "string" ? call.title.slice(0, 500) : undefined,
				locations: Array.isArray(call.locations) ? call.locations.slice(0, 16) : undefined,
				diffs,
			},
		};
		const tool: ContentBlock = {
			type: "tool_use",
			toolUseId: state.id,
			name: mapped.recognized ? mapped.nfToolName : `agy:${call.name || "unknown"}`,
			input: state.approvalInput,
			outputIndex: outputIndex++,
		};
		return {
			type: "block_complete",
			block: tool,
			onToolPersisted: (binding) => {
				state.binding = binding;
			},
		};
	};
	const settle = (state: ToolState, isError: boolean, output: string): AgentEvent => {
		state.settled = true;
		const mapped = mapAgyTool(state.call.name ?? "", toolInput(state.call));
		return {
			type: "tool_result",
			toolUseId: state.id,
			toolCallBinding: state.binding,
			toolName: mapped.recognized ? mapped.nfToolName : `agy:${state.call.name || "unknown"}`,
			output: output.slice(0, 192_000),
			isError,
			metadata: { executor: "provider", antigravity: state.approvalInput?._agy },
		};
	};

	try {
		try {
			for await (const item of queue) {
				if (approvalSignal.aborted) break;
				switch (item.type) {
					case "text":
					case "thought": {
						chars += item.text.length;
						if (chars > MAX_TURN_CHARS) throw new Error("Antigravity 本轮输出超限");
						sawOutput ||= Boolean(item.text);
						if (block && (block.kind !== item.type || block.messageId !== item.messageId)) {
							const checkpoint = takeBlock();
							if (checkpoint) yield checkpoint;
						}
						block ??= {
							kind: item.type,
							messageId: item.messageId,
							id: randomUUID(),
							text: "",
							revision: 0,
							outputIndex: outputIndex++,
						};
						const offset = block.text.length;
						block.text += item.text;
						if (item.type === "text") text += item.text;
						yield {
							type: item.type === "text" ? "stream_text" : "stream_reasoning",
							text: item.text,
							blockId: block.id,
							blockTextOffset: offset,
							blockRevision: ++block.revision,
							outputIndex: block.outputIndex,
						};
						break;
					}
					case "permission": {
						const state = mergeTool(item.params.toolCall);
						const checkpoint = takeBlock();
						if (checkpoint) yield checkpoint;
						if (!state.announced) yield announce(state);
						let decision: AgyPermissionDecision = {
							allow: false,
							reason: "工具审批缺少当前回执或已经处理",
						};
						const canAllow =
							Array.isArray(item.params.options) &&
							item.params.options.some(
								(option) => option?.kind === "allow_once" && option.optionId,
							);
						if (!canAllow) decision.reason = "上游没有提供单次放行选项";
						if (
							canAllow &&
							!state.requested &&
							!state.settled &&
							state.binding &&
							state.approvalInput &&
							!approvalSignal.aborted
						) {
							state.requested = true;
							try {
								const receipt = {
									toolUseId: state.id,
									binding: state.binding,
									input: state.approvalInput,
									signal: approvalSignal,
								};
								decision =
									(await untilAborted(
										options.decidePermission(
											{ ...item.params, toolCall: { ...state.call } },
											receipt,
										),
										approvalSignal,
									)) ?? CANCELLED;
							} catch {
								decision = { allow: false, reason: "Antigravity 工具审批失败" };
							}
						}
						if (approvalSignal.aborted || replied) decision = CANCELLED;
						state.approved ||= decision.allow;
						if (!decision.allow) state.reason ??= decision.reason;
						pending.delete(item);
						item.settle(decision);
						if (decision.allow)
							yield { type: "tool_executing", toolUseId: state.id, executionStartedAt: Date.now() };
						break;
					}
					case "tool_call":
					case "tool_call_update": {
						const state = mergeTool(item.toolCall);
						if (state.settled) break;
						const { status } = state.call;
						if (status !== "completed" && status !== "failed") break;
						if (!state.announced) {
							const checkpoint = takeBlock();
							if (checkpoint) yield checkpoint;
							yield announce(state);
						}
						const unapproved = status === "completed" && !state.approved;
						const message = unapproved
							? "上游报告了未经过 NF 审批的工具完成，已停止本轮"
							: undefined;
						yield settle(
							state,
							status === "failed" || unapproved,
							[message ?? state.reason, extractOutput(state.call)].filter(Boolean).join("\n"),
						);
						if (message) throw new Error(message);
						break;
					}
					case "usage": {
						if (++presentationUpdates > 256) break;
						options.onPresentation?.(item);
						const { used, size } = item;
						if (
							typeof used === "number" &&
							typeof size === "number" &&
							Number.isFinite(used) &&
							Number.isFinite(size) &&
							size > 0 &&
							used >= 0
						) {
							const percentage = Math.min(100, Math.round((used / size) * 100));
							yield {
								type: "context_usage",
								source: "upstream",
								percentage,
								contextWindow: size,
								snapshot: {
									requestId,
									startedAt,
									source: "upstream",
									percentage,
									occupiedTokens: used,
									contextWindow: size,
									inputCharacters: null,
									composition: null,
								},
							};
						}
						break;
					}
					case "plan":
					case "mode":
					case "subagent":
					case "compaction":
					case "notice":
						if (++presentationUpdates <= 256) options.onPresentation?.(item);
						break;
					case "unknown":
						logger.debug("忽略未知 Antigravity 更新", { kind: item.sessionUpdate.slice(0, 80) });
						break;
				}
			}
		} catch (error) {
			failure = error;
			cancel();
		}

		const aborted = signal.aborted || stopReason === "cancelled";
		if (
			stopReason === "end_turn" &&
			[...tools.values()].some((state) => state.approved && !state.settled)
		) {
			failure ??= new Error("Antigravity 在已批准的工具返回结果前结束了本轮");
		}
		const completed = !failure && !aborted && stopReason === "end_turn";
		const checkpoint = takeBlock(completed);
		if (checkpoint) yield checkpoint;
		for (const state of tools.values()) {
			if (state.binding && !state.settled)
				yield settle(state, true, state.reason ?? "Antigravity 没有返回工具结算结果");
		}
		if (aborted) {
			yield { type: "error", message: "Aborted" };
			return;
		}
		if (failure) throw new AgyPromptError(failure, !cancelled && !sawOutput && tools.size === 0);
		if (sawOutput || tools.size)
			yield { type: "assistant_message", text, toolUses: [], outputCompleted: completed };
		if (completed) yield { type: "done" };
		else if (stopReason === "max_tokens")
			yield { type: "output_truncated", message: "Antigravity 达到单轮输出上限" };
		else
			yield {
				type: "error",
				message: `Antigravity 未完成本轮（${stopReason ?? "未返回结束原因"}）`,
			};
	} finally {
		signal.removeEventListener("abort", cancel);
		unsubscribe();
		clearDispatcher();
		const needsDrain = !replied;
		cancel();
		if (
			needsDrain &&
			!(await untilAborted(
				prompt.then(() => true),
				AbortSignal.timeout(CANCEL_GRACE_MS),
			))
		) {
			await client.close().catch(() => undefined);
		}
	}
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
	return new Promise((resolve, reject) => {
		const abort = () => resolve(undefined);
		if (signal.aborted) abort();
		else signal.addEventListener("abort", abort, { once: true });
		void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
	});
}

function toolInput(call: AcpToolCall): Record<string, unknown> {
	return call.rawInput && typeof call.rawInput === "object" && !Array.isArray(call.rawInput)
		? call.rawInput
		: {};
}

function extractOutput(call: AcpToolCall): string {
	const output = (Array.isArray(call.content) ? call.content : [])
		.map((part) => {
			const inner = (part?.content as { text?: unknown } | undefined)?.text;
			return typeof inner === "string" ? inner : typeof part?.text === "string" ? part.text : "";
		})
		.filter(Boolean)
		.join("\n");
	return (
		output ||
		(typeof call.rawOutput === "string"
			? call.rawOutput
			: call.rawOutput != null
				? JSON.stringify(call.rawOutput)
				: typeof call.title === "string"
					? call.title
					: "")
	);
}

class EventQueue implements AsyncIterable<QueueItem> {
	private items: Array<{ item: QueueItem; chars: number }> = [];
	private queuedChars = 0;
	private failure?: Error;
	private wake?: () => void;
	closed = false;

	push(item: QueueItem, payload: unknown = item): void {
		if (this.closed) return;
		const chars = JSON.stringify(payload).length;
		if (this.items.length >= MAX_QUEUED_ITEMS || this.queuedChars + chars > MAX_QUEUED_CHARS) {
			this.failure = new Error("Antigravity 事件积压超限");
			this.close();
			return;
		}
		this.items.push({ item, chars });
		this.queuedChars += chars;
		this.wake?.();
	}

	close(): void {
		this.closed = true;
		this.wake?.();
	}

	async *[Symbol.asyncIterator](): AsyncIterator<QueueItem> {
		while (true) {
			if (this.failure) throw this.failure;
			const next = this.items.shift();
			if (next) {
				this.queuedChars -= next.chars;
				yield next.item;
			} else if (this.closed) {
				return;
			} else {
				await new Promise<void>((resolve) => {
					this.wake = resolve;
				});
				this.wake = undefined;
			}
		}
	}
}
