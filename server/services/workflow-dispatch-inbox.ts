import { and, eq } from "drizzle-orm";
import { activeDatabaseBackend, db } from "../db";
import { workflowChecks, workflowDeliveries } from "../db/schema";
import type { AgentInputPart } from "../lib/agent/types";
import { logger } from "../lib/logger";
import type { Locale } from "../lib/prompt-i18n";
import {
	assertInboxClaimOwner,
	deliverInboxInjection,
	inboxClaim,
	inboxMetadata,
	notifyAgentInboxChanged,
	runtimeInbox,
	wakeInboxIfEligible,
} from "./agent-runtime/inbox";
import type { RuntimeTx } from "./agent-runtime/mailbox-types";
import type { RuntimeMailboxRow } from "./agent-runtime/runtime-queue-port";
import { runAtomicWrite } from "./agent-runtime/runtime-write";
import {
	isWorkflowMailboxRow,
	WORKFLOW_INJECTION_SOURCE,
	type WorkflowMailboxMetadata,
	workflowMailboxSourceKey,
} from "./workflow-dispatch-provenance";
import {
	assertWorkflowRouteTx,
	WorkflowDeliveryRevoked,
	workflowCheckSourceMessage,
} from "./workflow-dispatch-store";

export function wakeWorkflowRecipient(narratorId: string, locale?: Locale): void {
	// 安全唤醒只在没有执行拥有者时尝试；不打断，不覆盖错误或手动停止。
	void wakeInboxIfEligible(narratorId, locale).catch(() => {
		logger.warn("工作流收件唤醒已延后", { narratorId });
	});
}

export function enqueueWorkflowDelivery(checkId: string, edgeId: string): string | undefined {
	if (activeDatabaseBackend !== "sqlite") return undefined;
	const recipient = runAtomicWrite(db, "workflow.enqueueDelivery", (tx) => {
		const receipt = tx
			.select()
			.from(workflowDeliveries)
			.where(
				and(
					eq(workflowDeliveries.checkId, checkId),
					eq(workflowDeliveries.edgeId, edgeId),
					eq(workflowDeliveries.state, "pending"),
				),
			)
			.get();
		const check = tx.select().from(workflowChecks).where(eq(workflowChecks.id, checkId)).get();
		if (!receipt || !check) return undefined;
		if (
			check.status !== "running" ||
			(check.event?.expiresAt != null && check.event.expiresAt <= Date.now())
		)
			return undefined;
		const where = and(
			eq(workflowDeliveries.checkId, checkId),
			eq(workflowDeliveries.edgeId, edgeId),
		);
		try {
			const { sourceTitle } = assertWorkflowRouteTx(tx, check, receipt);
			const workflow = { checkId, edgeId };
			const metadata = {
				workflow,
				sender: { id: check.narratorId, title: sourceTitle.slice(0, 180) },
			} satisfies WorkflowMailboxMetadata;
			const result = runtimeInbox.enqueueWorkflow(
				{
					kind: "agent_message",
					narratorId: receipt.recipientId,
					sourceNarratorId: check.narratorId,
					workflow,
					metadata,
					text: receipt.text,
					projectedByteSize: Buffer.byteLength(receipt.text) + 4096,
				},
				tx,
			);
			if (!("delivery" in result)) {
				tx.update(workflowDeliveries).set({ state: "failed", text: "" }).where(where).run();
				return undefined;
			}
			const { delivery } = result;
			if (!delivery.recipientMessageId) throw new Error("工作流收件缺少预留消息 ID");
			const state =
				delivery.state === "materialized"
					? "delivered"
					: delivery.state === "cancelled" || delivery.state === "failed"
						? delivery.state
						: "queued";
			tx.update(workflowDeliveries)
				.set({ state, text: "", recipientMessageId: delivery.recipientMessageId })
				.where(where)
				.run();
			return state === "queued" ? receipt.recipientId : undefined;
		} catch (error) {
			if (!(error instanceof WorkflowDeliveryRevoked)) throw error;
			tx.update(workflowDeliveries).set({ state: "cancelled", text: "" }).where(where).run();
			return undefined;
		}
	});
	if (recipient) notifyAgentInboxChanged(recipient);
	return recipient;
}

function deliveryWhere(recipientId: string, recipientMessageId: string) {
	return and(
		eq(workflowDeliveries.recipientMessageId, recipientMessageId),
		eq(workflowDeliveries.recipientId, recipientId),
		eq(workflowDeliveries.state, "queued"),
	);
}

function authorizeClaimTx(tx: RuntimeTx, row: RuntimeMailboxRow, messageId: string): string | null {
	const binding = tx
		.select({ receipt: workflowDeliveries, check: workflowChecks })
		.from(workflowDeliveries)
		.innerJoin(workflowChecks, eq(workflowChecks.id, workflowDeliveries.checkId))
		.where(deliveryWhere(row.narratorId, messageId))
		.get();
	if (
		!binding ||
		binding.check.narratorId !== row.sourceNarratorId ||
		row.sourceKey !== workflowMailboxSourceKey(binding.receipt.checkId, binding.receipt.edgeId)
	)
		throw new WorkflowDeliveryRevoked();
	assertWorkflowRouteTx(tx, binding.check, binding.receipt);
	return workflowCheckSourceMessage(binding.check);
}

/** 在已有的收件箱拥有者内物化；断线和撤权不会写入对话或阻塞队列头。 */
export async function deliverClaimedWorkflowInbox(
	row: RuntimeMailboxRow,
	locale: Locale,
	schedule: "none" | "onNextTurn",
): Promise<AgentInputPart | undefined> {
	if (activeDatabaseBackend !== "sqlite" || !isWorkflowMailboxRow(row) || !row.recipientMessageId)
		throw new Error("无效的宿主工作流收件");
	const claim = inboxClaim(row);
	const messageId = row.recipientMessageId;
	const { sender, workflow } = inboxMetadata<WorkflowMailboxMetadata>(row);
	if (
		!sender ||
		sender.id !== row.sourceNarratorId ||
		!workflow ||
		row.sourceKey !== workflowMailboxSourceKey(workflow.checkId, workflow.edgeId)
	)
		throw new Error("无效的工作流宿主来源");
	const content = `${locale === "zh-CN" ? "工作流自动消息" : "Automated workflow message"}:\n${row.text}`;
	try {
		// 已撤权的普通排队项无需进入持久化重试；写历史的同一事务仍要再次复验。
		const fromMessageId = runAtomicWrite(db, "workflow.probeClaim", (tx) =>
			authorizeClaimTx(tx, row, messageId),
		);
		const result = await deliverInboxInjection(
			row.narratorId,
			{
				messageId,
				role: "sys",
				content,
				source: WORKFLOW_INJECTION_SOURCE,
				body: {
					kind: "messages",
					items: [
						{
							fromId: sender.id,
							fromTitle: sender.title,
							fromMessageId,
							text: row.text,
						},
					],
				},
				locale,
				schedule,
				onPersist: (tx, persistedId, refId) => {
					authorizeClaimTx(tx, row, persistedId);
					runtimeInbox.materializeInTransaction(tx, claim, { messageId: persistedId, refId });
					tx.update(workflowDeliveries)
						.set({ state: "delivered" })
						.where(deliveryWhere(row.narratorId, persistedId))
						.run();
				},
			},
			claim,
		);
		if (!result.messageId) return undefined;
		return {
			text: result.turnText ?? content,
			messageId: result.messageId,
			mailboxOrigin: "workflow",
		};
	} catch (error) {
		if (!(error instanceof WorkflowDeliveryRevoked)) throw error;
		runAtomicWrite(db, "workflow.cancelClaim", (tx) => {
			assertInboxClaimOwner(claim);
			runtimeInbox.cancelClaim(claim, error.message, tx);
			tx.update(workflowDeliveries)
				.set({ state: "cancelled" })
				.where(deliveryWhere(row.narratorId, messageId))
				.run();
		});
		return undefined;
	} finally {
		notifyAgentInboxChanged(row.narratorId);
	}
}
