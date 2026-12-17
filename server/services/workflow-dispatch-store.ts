import {
	WORKFLOW_LIMITS,
	type WorkflowChain,
	type WorkflowDispatchEvent,
	type WorkflowSendCondition,
	type WorkflowTriggerSource,
} from "@shared/workflow";
import { and, asc, eq, gte, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { db } from "../db";
import {
	narratorMessageRefs,
	narratorMessages,
	narrators,
	workflowChecks,
	workflowDeliveries,
	workflowEdges,
	workflowEdgeTypes,
	workflowMembers,
} from "../db/schema";
import { LOCAL_DEVICE_ID } from "../lib/agent/execution/backend";
import { localPathSemantics } from "../lib/agent/execution/path-semantics";
import type { AgentInputPart } from "../lib/agent/types";
import { AppError } from "../lib/errors";
import { getDisabledToolSet } from "../lib/narrator-custom-traits";
import type { RuntimeTx } from "./agent-runtime/mailbox-types";
import { runAtomicWrite } from "./agent-runtime/runtime-write";
import type { NarratorPrincipal } from "./narrator-acl";
import {
	assertCommunicationAccessTx,
	assertCommunicationCeilingTx,
	communicationAuthorityText,
	currentCommunicationPrincipalTx,
} from "./narrator-communication/access";
import {
	boundedWorkflowText,
	matchesWorkflowTarget,
	WORKFLOW_TURN_INPUTS,
} from "./workflow-dispatch-provenance";
import { workflowDirectionTx } from "./workflow-membership";

export type DispatchCheck = typeof workflowChecks.$inferSelect;
export type DispatchDelivery = typeof workflowDeliveries.$inferSelect;
type ReadTx = Pick<RuntimeTx, "select" | "all">;

interface WorkflowEventEvidence {
	narratorId: string;
	actorId: string;
	locale: string;
	input: readonly AgentInputPart[];
	output: string;
}

export interface CompletedWorkflowTurn extends WorkflowEventEvidence {
	assistantId: string;
	kind?: "reply" | "beforeContinuation" | "sessionEnded";
	expiresAt?: number;
	hasFreshInput?: boolean;
}

export interface WorkflowGitPush extends WorkflowEventEvidence {
	kind: "gitPushed";
	receiptId: string;
	checkoutPath: string;
}

export type WorkflowEventInput = CompletedWorkflowTurn | WorkflowGitPush;

function conditionMatches(
	condition: WorkflowSendCondition | undefined,
	kind: WorkflowDispatchEvent,
	humanInput: string,
) {
	if (!condition || condition.kind === "custom") return kind === "reply";
	if (condition.kind === "userRequested") return kind === "reply" && !!humanInput;
	return condition.kind === kind;
}

function explicitHumanInput(tx: ReadTx, event: WorkflowEventInput): string {
	const ids = [
		...new Set(
			event.input.filter((part) => !part.mailboxOrigin).flatMap((part) => part.messageId ?? []),
		),
	];
	if (!ids.length) return "";
	const rows = tx
		.select({ text: narratorMessages.contentText })
		.from(narratorMessages)
		.innerJoin(narratorMessageRefs, eq(narratorMessageRefs.messageId, narratorMessages.id))
		.where(
			and(
				eq(narratorMessages.narratorId, event.narratorId),
				eq(narratorMessageRefs.narratorId, event.narratorId),
				eq(narratorMessages.role, "user"),
				eq(narratorMessages.createdBy, event.actorId),
				or(eq(narratorMessages.origin, "user"), isNull(narratorMessages.origin)),
				isNull(narratorMessages.parentToolUseId),
				inArray(narratorMessages.id, ids),
			),
		)
		.orderBy(asc(narratorMessageRefs.seq))
		.limit(WORKFLOW_TURN_INPUTS)
		.all();
	return boundedWorkflowText(rows.map((row) => boundedWorkflowText(row.text ?? "")).join("\n\n"));
}

export function recordWorkflowCheck(turn: WorkflowEventInput): string | undefined {
	const kind = turn.kind ?? "reply";
	const sourceMessageId = "assistantId" in turn ? turn.assistantId : null;
	const checkoutPath = turn.kind === "gitPushed" ? turn.checkoutPath : undefined;
	const expiresAt = "expiresAt" in turn ? turn.expiresAt : undefined;
	const allowLegacy = !("hasFreshInput" in turn && turn.hasFreshInput === false);
	const id =
		turn.kind === "gitPushed"
			? `gitPushed:${turn.narratorId}:${turn.receiptId}`
			: kind === "reply"
				? turn.assistantId
				: `${kind}:${turn.assistantId}`;
	if (turn.input.length > WORKFLOW_TURN_INPUTS) return;
	return runAtomicWrite(db, "workflow.recordCheck", (tx) => {
		const member = getWorkflowEventMember(tx, turn.narratorId);
		if (!member || (checkoutPath && !sameCheckout(member, checkoutPath))) return;
		if (sourceMessageId && !hasWorkflowReply(tx, turn.narratorId, sourceMessageId)) return;
		const principal = currentCommunicationPrincipalTx(tx, turn.actorId);
		assertWorkflowSource(tx, turn.narratorId, principal);
		const candidates = tx
			.select({
				id: workflowEdges.id,
				toId: workflowEdges.toId,
				revision: workflowEdges.revision,
				rule: workflowEdges.rule,
			})
			.from(workflowEdges)
			.where(
				and(eq(workflowEdges.fromId, turn.narratorId), eq(workflowEdges.rootId, member.rootId)),
			)
			.limit(WORKFLOW_LIMITS.members)
			.all();
		const humanInput =
			kind === "reply" && candidates.some(({ rule }) => rule?.condition.kind === "userRequested")
				? explicitHumanInput(tx, turn)
				: "";
		const origin = readTurnOrigin(tx, turn, member.rootId, sourceMessageId ?? id);
		const chain = origin?.chain;
		const routes = candidates.flatMap(({ id, toId, revision, rule }) => {
			if (!matchesWorkflowTarget(rule?.content, toId, origin?.triggerSource)) return [];
			if ((!rule && !allowLegacy) || !conditionMatches(rule?.condition, kind, humanInput))
				return [];
			try {
				targetAuthority(tx, turn.narratorId, toId, principal);
				return [{ id, revision }];
			} catch (error) {
				if (error instanceof WorkflowDeliveryRevoked) return [];
				throw error;
			}
		});
		if (!routes.length && (kind !== "reply" || !allowLegacy)) return;
		const skip = !chain
			? "chain_provenance_unavailable"
			: chain.edgeIds.length >= WORKFLOW_LIMITS.hops
				? "chain_limit"
				: null;
		const inserted = tx
			.insert(workflowChecks)
			.values({
				id,
				sourceMessageId,
				rootId: member.rootId,
				narratorId: turn.narratorId,
				actorId: turn.actorId,
				locale: turn.locale,
				input: skip
					? ""
					: boundedWorkflowText(
							turn.input.map((part) => boundedWorkflowText(part.text)).join("\n\n"),
						),
				output: skip ? "" : boundedWorkflowText(turn.output),
				event: {
					kind,
					routes,
					humanInput: skip || !humanInput ? undefined : humanInput,
					triggerSource: origin?.triggerSource,
					checkoutPath,
					expiresAt,
				},
				chainJson: chain ?? null,
				status: skip ? "skipped" : "pending",
				error: skip,
				createdAt: new Date().toISOString(),
			})
			.onConflictDoNothing()
			.returning({ id: workflowChecks.id })
			.get()?.id;
		return skip ? undefined : inserted;
	});
}

function getWorkflowEventMember(tx: ReadTx, narratorId: string) {
	return tx
		.select({ rootId: workflowMembers.rootId, path: workflowMembers.path, cwd: narrators.cwd })
		.from(workflowMembers)
		.innerJoin(narrators, eq(narrators.id, workflowMembers.narratorId))
		.where(and(eq(workflowMembers.narratorId, narratorId), eq(workflowMembers.state, "active")))
		.get();
}

function sameCheckout(member: { path: string; cwd: string | null }, checkoutPath: string) {
	return (
		!!member.cwd &&
		localPathSemantics.equals(member.path, checkoutPath) &&
		localPathSemantics.equals(member.cwd, checkoutPath)
	);
}

function hasWorkflowReply(tx: ReadTx, narratorId: string, messageId: string) {
	return !!tx
		.select({ id: narratorMessages.id })
		.from(narratorMessages)
		.innerJoin(narratorMessageRefs, eq(narratorMessageRefs.messageId, narratorMessages.id))
		.where(
			and(
				eq(narratorMessages.id, messageId),
				eq(narratorMessages.narratorId, narratorId),
				eq(narratorMessageRefs.narratorId, narratorId),
				eq(narratorMessages.role, "assistant"),
				isNull(narratorMessages.parentToolUseId),
			),
		)
		.get();
}

function workflowReceipts(tx: ReadTx, narratorId: string, rootId: string, messageIds: string[]) {
	return tx
		.select({
			chainId: workflowDeliveries.chainId,
			edgeId: workflowDeliveries.edgeId,
			chain: workflowChecks.chainJson,
			id: workflowChecks.narratorId,
			messageId: narratorMessageRefs.messageId,
		})
		.from(workflowDeliveries)
		.innerJoin(workflowChecks, eq(workflowChecks.id, workflowDeliveries.checkId))
		.innerJoin(
			narratorMessageRefs,
			and(
				eq(narratorMessageRefs.messageId, workflowDeliveries.recipientMessageId),
				eq(narratorMessageRefs.narratorId, narratorId),
			),
		)
		.innerJoin(narratorMessages, eq(narratorMessages.id, narratorMessageRefs.messageId))
		.where(
			and(
				eq(workflowDeliveries.recipientId, narratorId),
				eq(workflowChecks.rootId, rootId),
				inArray(workflowDeliveries.recipientMessageId, messageIds),
				eq(workflowDeliveries.state, "delivered"),
				eq(narratorMessages.narratorId, narratorId),
				eq(narratorMessages.role, "sys"),
				eq(narratorMessages.origin, "system"),
				isNull(narratorMessages.createdBy),
				isNull(narratorMessages.parentToolUseId),
			),
		)
		.limit(messageIds.length)
		.all();
}

export function readWorkflowTrigger(
	tx: ReadTx,
	narratorId: string,
	rootId: string,
	messageId: string,
	chainId?: string,
): WorkflowTriggerSource | undefined {
	const row = workflowReceipts(tx, narratorId, rootId, [messageId])[0];
	if (!row || row.chain?.id !== row.chainId || (chainId && chainId !== row.chainId)) return;
	return { id: row.id, messageId: row.messageId };
}

/** 只检查本次登记的历史范围；用户接管、旧批次混收或范围不完整时都不猜来源。 */
export function recoverWorkflowInput(
	narratorId: string,
	historyStartSeq: number,
): AgentInputPart | undefined {
	const rows = db
		.select({
			messageId: narratorMessageRefs.messageId,
			role: narratorMessages.role,
			delivery: workflowDeliveries.recipientMessageId,
		})
		.from(narratorMessageRefs)
		.innerJoin(narratorMessages, eq(narratorMessages.id, narratorMessageRefs.messageId))
		.leftJoin(
			workflowDeliveries,
			and(
				eq(workflowDeliveries.recipientMessageId, narratorMessageRefs.messageId),
				eq(workflowDeliveries.recipientId, narratorId),
				eq(workflowDeliveries.state, "delivered"),
			),
		)
		.where(
			and(
				eq(narratorMessageRefs.narratorId, narratorId),
				gte(narratorMessageRefs.seq, historyStartSeq),
			),
		)
		.orderBy(asc(narratorMessageRefs.seq))
		.limit(WORKFLOW_TURN_INPUTS + 1)
		.all();
	if (rows.length > WORKFLOW_TURN_INPUTS || rows.some((row) => row.role === "user")) return;
	const receipts = rows.filter((row) => row.delivery);
	if (receipts.length !== 1) return;
	const messageId = receipts[0].messageId;
	const member = getWorkflowEventMember(db, narratorId);
	if (!member || !readWorkflowTrigger(db, narratorId, member.rootId, messageId)) return;
	const message = db
		.select({ text: narratorMessages.contentText })
		.from(narratorMessages)
		.where(eq(narratorMessages.id, messageId))
		.get();
	return { messageId, text: boundedWorkflowText(message?.text ?? ""), mailboxOrigin: "workflow" };
}

function readTurnOrigin(
	tx: ReadTx,
	turn: WorkflowEventEvidence,
	rootId: string,
	chainAnchor: string,
): { chain: WorkflowChain; triggerSource?: WorkflowTriggerSource } | undefined {
	const inputs = turn.input.filter((part) => part.mailboxOrigin === "workflow");
	if (!inputs.length) return { chain: { id: chainAnchor, edgeIds: [] } };
	if (inputs.some((part) => !part.messageId)) return;
	const ids = [...new Set(inputs.flatMap((part) => part.messageId ?? []))];
	const rows = workflowReceipts(tx, turn.narratorId, rootId, ids);
	const id = rows[0]?.chainId;
	if (
		!id ||
		rows.length !== ids.length ||
		rows.some((row) => row.chainId !== id || row.chain?.id !== id)
	)
		return;
	// 旧批次同链合流仍合并已走方向，但不能选其中一条当作触发来源。
	return {
		chain: {
			id,
			edgeIds: [...new Set(rows.flatMap((row) => [...(row.chain?.edgeIds ?? []), row.edgeId]))],
		},
		triggerSource: rows.length === 1 ? { id: rows[0].id, messageId: rows[0].messageId } : undefined,
	};
}

export class WorkflowDeliveryRevoked extends Error {
	constructor() {
		super("Workflow delivery is no longer authorized");
	}
}

function detectDenied(error: unknown): never {
	if (error instanceof AppError && (error.statusCode === 403 || error.statusCode === 404))
		throw new WorkflowDeliveryRevoked();
	throw error;
}

function localEndpoint(tx: ReadTx, narratorId: string) {
	const [endpoint] = tx.all<{ title: string; traits: string | null; deviceId: string | null }>(
		sql`SELECT n.title, n.traits, n.default_device_id AS deviceId FROM narrators n
		WHERE n.id = ${narratorId} AND n.type = 'primary' AND n.hidden_from_lists = 0
		AND n.status <> 'archived' AND ${sql.raw(communicationAuthorityText("n"))} LIMIT 1`,
	);
	if (!endpoint || (endpoint.deviceId && endpoint.deviceId !== LOCAL_DEVICE_ID))
		throw new WorkflowDeliveryRevoked();
	return endpoint;
}

export function workflowCheckSourceMessage(check: DispatchCheck) {
	return check.sourceMessageId ?? (check.event ? null : check.id);
}

function assertWorkflowSource(tx: ReadTx, narratorId: string, principal: NarratorPrincipal) {
	const source = localEndpoint(tx, narratorId);
	assertCommunicationAccessTx(tx, narratorId, principal, "write");
	assertCommunicationCeilingTx(tx, narratorId, principal.userId);
	if (getDisabledToolSet(source.traits).has("Send")) throw new WorkflowDeliveryRevoked();
	return source;
}

function sourceAuthority(tx: ReadTx, check: DispatchCheck) {
	try {
		const trigger = check.event?.triggerSource;
		if (
			trigger &&
			(!check.chainJson ||
				!trigger.messageId ||
				readWorkflowTrigger(
					tx,
					check.narratorId,
					check.rootId,
					trigger.messageId,
					check.chainJson.id,
				)?.id !== trigger.id)
		)
			throw new WorkflowDeliveryRevoked();
		const sourceMessageId = workflowCheckSourceMessage(check);
		if (sourceMessageId) {
			if (!hasWorkflowReply(tx, check.narratorId, sourceMessageId))
				throw new WorkflowDeliveryRevoked();
		} else {
			const path = check.event?.checkoutPath;
			const member = getWorkflowEventMember(tx, check.narratorId);
			if (
				check.event?.kind !== "gitPushed" ||
				!path ||
				member?.rootId !== check.rootId ||
				!sameCheckout(member, path)
			)
				throw new WorkflowDeliveryRevoked();
		}
		const principal = currentCommunicationPrincipalTx(tx, check.actorId);
		return { principal, title: assertWorkflowSource(tx, check.narratorId, principal).title };
	} catch (error) {
		return detectDenied(error);
	}
}

function targetAuthority(
	tx: ReadTx,
	sourceId: string,
	targetId: string,
	principal: NarratorPrincipal,
): string {
	try {
		if (workflowDirectionTx(tx, sourceId, targetId) !== true) throw new WorkflowDeliveryRevoked();
		assertCommunicationAccessTx(tx, targetId, principal, "write");
		return localEndpoint(tx, targetId).title;
	} catch (error) {
		return detectDenied(error);
	}
}

export function assertWorkflowRouteTx(
	tx: ReadTx,
	check: DispatchCheck,
	scheduled: {
		edgeId: string;
		edgeRevision: number;
		recipientId: string;
	},
): { sourceTitle: string; targetTitle: string } {
	const route = tx
		.select({ rule: workflowEdges.rule })
		.from(workflowEdges)
		.where(
			and(
				eq(workflowEdges.id, scheduled.edgeId),
				eq(workflowEdges.revision, scheduled.edgeRevision),
				eq(workflowEdges.rootId, check.rootId),
				eq(workflowEdges.fromId, check.narratorId),
				eq(workflowEdges.toId, scheduled.recipientId),
			),
		)
		.get();
	if (
		!route ||
		!matchesWorkflowTarget(route.rule?.content, scheduled.recipientId, check.event?.triggerSource)
	)
		throw new WorkflowDeliveryRevoked();
	const source = sourceAuthority(tx, check);
	return {
		sourceTitle: source.title,
		targetTitle: targetAuthority(tx, check.narratorId, scheduled.recipientId, source.principal),
	};
}

export function eligibleWorkflowRoutes(check: DispatchCheck) {
	return runAtomicWrite(db, "workflow.readRoutes", (tx) => {
		const edges = tx
			.select({
				id: workflowEdges.id,
				toId: workflowEdges.toId,
				revision: workflowEdges.revision,
				typeId: workflowEdges.typeId,
				rule: workflowEdges.rule,
				type: workflowEdgeTypes.name,
			})
			.from(workflowEdges)
			.leftJoin(
				workflowEdgeTypes,
				and(
					eq(workflowEdgeTypes.id, workflowEdges.typeId),
					eq(workflowEdgeTypes.rootId, check.rootId),
				),
			)
			.where(
				and(
					eq(workflowEdges.fromId, check.narratorId),
					eq(workflowEdges.rootId, check.rootId),
					or(isNotNull(workflowEdges.rule), sql`length(trim(${workflowEdges.prompt})) > 0`),
				),
			)
			.orderBy(asc(workflowEdges.id))
			.limit(WORKFLOW_LIMITS.members)
			.all();
		if (!edges.length || !check.chainJson) return [];
		const used = tx
			.select({ id: workflowDeliveries.edgeId })
			.from(workflowDeliveries)
			.where(eq(workflowDeliveries.chainId, check.chainJson.id))
			.limit(WORKFLOW_LIMITS.hops)
			.all();
		const visited = new Set([...check.chainJson.edgeIds, ...used.map((row) => row.id)]);
		if (visited.size >= WORKFLOW_LIMITS.hops) return [];
		const source = sourceAuthority(tx, check);
		const snapshot =
			check.event && new Map(check.event.routes.map(({ id, revision }) => [id, revision]));
		return edges.filter((edge) => {
			if (!matchesWorkflowTarget(edge.rule?.content, edge.toId, check.event?.triggerSource))
				return false;
			if (visited.has(edge.id) || (edge.typeId !== null && edge.type === null)) return false;
			if (snapshot ? snapshot.get(edge.id) !== edge.revision : edge.rule !== null) return false;
			try {
				targetAuthority(tx, check.narratorId, edge.toId, source.principal);
				return true;
			} catch (error) {
				if (error instanceof WorkflowDeliveryRevoked) return false;
				throw error;
			}
		});
	});
}

export type WorkflowRoute = ReturnType<typeof eligibleWorkflowRoutes>[number];

export function readWorkflowRoutePrompts(check: DispatchCheck, routes: readonly WorkflowRoute[]) {
	if (!routes.length) return [];
	return runAtomicWrite(db, "workflow.readRoutePrompts", (tx) => {
		const source = sourceAuthority(tx, check);
		return routes.flatMap((route) => {
			try {
				const title = targetAuthority(tx, check.narratorId, route.toId, source.principal);
				const current = tx
					.select({ prompt: workflowEdges.prompt, rule: workflowEdges.rule })
					.from(workflowEdges)
					.where(and(eq(workflowEdges.id, route.id), eq(workflowEdges.revision, route.revision)))
					.get();
				if (!current || (!current.rule && !current.prompt.trim())) return [];
				if (!matchesWorkflowTarget(current.rule?.content, route.toId, check.event?.triggerSource))
					return [];
				return [{ ...route, title: title.slice(0, 180), ...current }];
			} catch (error) {
				if (error instanceof WorkflowDeliveryRevoked) return [];
				throw error;
			}
		});
	});
}
