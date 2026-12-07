import type { AgentInputPart } from "../lib/agent/types";
import type { RuntimeMailboxRow } from "./agent-runtime/runtime-queue-port";
import type { ExecuteLoopResult } from "./narrator-executor";

export const WORKFLOW_INJECTION_SOURCE = "workflow_message";
export const WORKFLOW_MAILBOX_SOURCE_PREFIX = "workflow:";

export function workflowMailboxSourceKey(checkId: string, edgeId: string): string {
	return `${WORKFLOW_MAILBOX_SOURCE_PREFIX}${JSON.stringify([checkId, edgeId])}`;
}

/** 与真实 Send 回执分开，不能只凭可编辑的正文或标签来识别。 */
export function isWorkflowMailboxRow(
	row: Pick<RuntimeMailboxRow, "kind" | "sourceKey" | "sourceToolCallId" | "sourceAttempt">,
): boolean {
	return (
		row.kind === "agent_message" &&
		row.sourceToolCallId === null &&
		row.sourceAttempt === null &&
		row.sourceKey?.startsWith(WORKFLOW_MAILBOX_SOURCE_PREFIX) === true
	);
}

export interface WorkflowMailboxMetadata {
	workflow: { checkId: string; edgeId: string };
	sender: { id: string; title: string };
}

export function isWorkflowInputBlock(block: unknown): boolean {
	return (
		!!block &&
		typeof block === "object" &&
		"type" in block &&
		block.type === "system_injection" &&
		"source" in block &&
		block.source === WORKFLOW_INJECTION_SOURCE
	);
}

const ordinaryInboxParts = new WeakSet<AgentInputPart>();

/** 保持旧 Send 的输入片段契约；只在这一进程内为路由判定保留来源。 */
export function markSendAsWorkflowEvidence(part: AgentInputPart): AgentInputPart {
	ordinaryInboxParts.add(part);
	return part;
}

export function isWorkflowEvidenceFromInbox(part: AgentInputPart): boolean {
	return part.mailboxOrigin !== undefined || ordinaryInboxParts.has(part);
}

export const WORKFLOW_TURN_BYTES = 8192;
export const WORKFLOW_TURN_INPUTS = 64;

export function boundedWorkflowText(text: string, bytes = WORKFLOW_TURN_BYTES): string {
	// 先限 UTF-16 长度，避免把完整的长消息复制进 UTF-8 Buffer。
	const buffer = Buffer.from(text.slice(0, bytes));
	if (buffer.length <= bytes) return buffer.toString();
	let end = bytes;
	while ((buffer[end] & 0xc0) === 0x80) end--;
	return buffer.subarray(0, end).toString();
}

export function isNaturallyCompletedWorkflowPass(result: ExecuteLoopResult): boolean {
	return (
		result.completedNaturally === true &&
		!result.reasoningOnlyIdle &&
		!result.hasError &&
		!result.maxTurnsExceeded &&
		!result.aborted &&
		!result.interrupted &&
		!result.contextLengthExceeded &&
		!result.silentDisconnect &&
		!result.paymentRequired &&
		!result.modelUnavailable &&
		!result.retryableError &&
		result.finalText.trim().length > 0
	);
}

export interface WorkflowTurnHistoryRow {
	id: string;
	narratorId?: string;
	parentToolUseId?: string | null;
	role?: string;
	origin?: string | null;
	contentText?: string | null;
	contentJson: unknown;
}

/** 只取本轮输入，不取已经回答过的对话和工具输出。 */
export function workflowTurnHistoryInputs(
	narratorId: string,
	messages: readonly WorkflowTurnHistoryRow[],
	replayedIds: readonly string[],
): AgentInputPart[] {
	const result: AgentInputPart[] = [];
	let replayed: Set<string> | undefined;
	for (let i = messages.length - 1; i >= 0; i--) {
		const row = messages[i];
		if (row.parentToolUseId) continue;
		if (row.role === "assistant") break;
		if (row.narratorId !== narratorId) continue;
		if (row.role === "user") {
			if (
				(row.origin == null || row.origin === "user") &&
				!(
					Array.isArray(row.contentJson) &&
					row.contentJson.some((block) => block?.type === "segment_compact")
				)
			)
				result.push({ text: boundedWorkflowText(row.contentText ?? ""), messageId: row.id });
			else addNotice(row);
			// 紧跟这条人类输入前的工作流通知也属于这一实际请求。
			for (let j = i - 1; j >= 0; j--) {
				const preceding = messages[j];
				if (preceding.parentToolUseId) continue;
				if (preceding.role === "user" || preceding.role === "assistant") break;
				addNotice(preceding);
			}
			break;
		}
		addNotice(row);
	}
	return result.reverse();

	function addNotice(row: WorkflowTurnHistoryRow) {
		if (
			// 多保留一个让调用者判明超限；不能默默丢掉工作流链来源。
			result.length > WORKFLOW_TURN_INPUTS ||
			(row.role !== "sys" && row.role !== "user") ||
			row.narratorId !== narratorId ||
			!row.contentText ||
			!Array.isArray(row.contentJson)
		)
			return;
		const workflowOrigin = row.contentJson.some(isWorkflowInputBlock);
		if (
			!workflowOrigin &&
			!row.contentJson.some(
				(block) =>
					block?.type === "system_injection" &&
					block.body?.kind === "messages" &&
					["subagent_message", "agent_message", "team_message"].includes(block.source),
			)
		)
			return;
		replayed ??= new Set(replayedIds);
		if (replayed.has(row.id))
			result.push({
				text: boundedWorkflowText(row.contentText),
				messageId: row.id,
				mailboxOrigin: workflowOrigin ? "workflow" : "send",
			});
	}
}
