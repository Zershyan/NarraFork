import type { WorkflowSendContent, WorkflowTriggerSource } from "@shared/workflow";
import type { AgentInputPart } from "../lib/agent/types";
import type { RuntimeMailboxRow } from "./agent-runtime/runtime-queue-port";
import type { ExecuteLoopResult } from "./narrator-executor";

export const WORKFLOW_INJECTION_SOURCE = "workflow_message";
export const WORKFLOW_MAILBOX_SOURCE_PREFIX = "workflow:";

export function matchesWorkflowTarget(
	content: WorkflowSendContent | undefined,
	targetId: string,
	triggerSource?: WorkflowTriggerSource,
): boolean {
	return content?.kind !== "conclusionToTrigger" || triggerSource?.id === targetId;
}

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

export function workflowTurnHistoryInputs(
	narratorId: string,
	messages: readonly WorkflowTurnHistoryRow[],
	replayedIds: readonly string[],
): AgentInputPart[] {
	const result: AgentInputPart[] = [];
	let replayed: Set<string> | undefined;
	let seenUser = false;
	for (let i = messages.length - 1; i >= 0 && result.length <= WORKFLOW_TURN_INPUTS; i--) {
		const row = messages[i];
		if (row.parentToolUseId) continue;
		if (row.role === "assistant") break;
		if (row.narratorId !== narratorId || (row.role !== "sys" && row.role !== "user")) continue;
		const blocks = Array.isArray(row.contentJson) ? row.contentJson : [];
		if (row.role === "user") {
			if (seenUser) break;
			seenUser = true;
			if (
				(row.origin == null || row.origin === "user") &&
				!blocks.some((block) => block?.type === "segment_compact")
			) {
				result.push({ text: boundedWorkflowText(row.contentText ?? ""), messageId: row.id });
				continue;
			}
		}
		// 一份工作只从自己的来信开始；用户独立请求不沿用前一封来信。
		const workflow = blocks.some(isWorkflowInputBlock);
		if (workflow && seenUser) break;
		if (
			!workflow &&
			!blocks.some(
				(block) =>
					block?.type === "system_injection" &&
					block.body?.kind === "messages" &&
					["subagent_message", "agent_message", "team_message"].includes(block.source),
			)
		)
			continue;
		replayed ??= new Set(replayedIds);
		if (!row.contentText || !replayed.has(row.id)) continue;
		result.push({
			text: boundedWorkflowText(row.contentText),
			messageId: row.id,
			mailboxOrigin: workflow ? "workflow" : "send",
		});
		if (workflow) break;
	}
	return result.reverse();
}
