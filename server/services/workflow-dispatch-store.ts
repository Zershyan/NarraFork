import { WORKFLOW_LIMITS, type WorkflowChain } from "@shared/workflow";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "../db";
import {
	narratorMessageRefs,
	narratorMessages,
	workflowChecks,
	workflowDeliveries,
	workflowEdges,
	workflowEdgeTypes,
	workflowMembers,
} from "../db/schema";
import { LOCAL_DEVICE_ID } from "../lib/agent/execution/backend";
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
import { boundedWorkflowText, WORKFLOW_TURN_INPUTS } from "./workflow-dispatch-provenance";
import { workflowDirectionTx } from "./workflow-membership";

export type DispatchCheck = typeof workflowChecks.$inferSelect;
export type DispatchDelivery = typeof workflowDeliveries.$inferSelect;
type ReadTx = Pick<RuntimeTx, "select" | "all">;

export interface CompletedWorkflowTurn {
	assistantId: string;
	narratorId: string;
	actorId: string;
	locale: string;
	input: readonly AgentInputPart[];
	output: string;
}

export function recordWorkflowCheck(turn: CompletedWorkflowTurn): boolean {
	const member = db
		.select({ rootId: workflowMembers.rootId })
		.from(workflowMembers)
		.where(
			and(eq(workflowMembers.narratorId, turn.narratorId), eq(workflowMembers.state, "active")),
		)
		.get();
	if (!member) return false;
	return runAtomicWrite(db, "workflow.recordCheck", (tx) => {
		const assistant = tx
			.select({ id: narratorMessages.id })
			.from(narratorMessages)
			.innerJoin(narratorMessageRefs, eq(narratorMessageRefs.messageId, narratorMessages.id))
			.where(
				and(
					eq(narratorMessages.id, turn.assistantId),
					eq(narratorMessages.narratorId, turn.narratorId),
					eq(narratorMessageRefs.narratorId, turn.narratorId),
					eq(narratorMessages.role, "assistant"),
					isNull(narratorMessages.parentToolUseId),
				),
			)
			.limit(1)
			.get();
		if (!assistant) return false;
		const chain = readTurnChain(tx, turn, member.rootId);
		const skip = !chain
			? "chain_provenance_unavailable"
			: chain.edgeIds.length >= WORKFLOW_LIMITS.hops
				? "chain_limit"
				: null;
		return !!tx
			.insert(workflowChecks)
			.values({
				id: assistant.id,
				rootId: member.rootId,
				narratorId: turn.narratorId,
				actorId: turn.actorId,
				locale: turn.locale,
				input: skip
					? ""
					: boundedWorkflowText(
							turn.input
								.slice(0, WORKFLOW_TURN_INPUTS)
								.map((part) => part.text)
								.join("\n\n"),
						),
				output: skip ? "" : boundedWorkflowText(turn.output),
				chainJson: chain ?? null,
				status: skip ? "skipped" : "pending",
				error: skip,
				createdAt: new Date().toISOString(),
			})
			.onConflictDoNothing()
			.returning({ id: workflowChecks.id })
			.get();
	});
}

function readTurnChain(
	tx: ReadTx,
	turn: CompletedWorkflowTurn,
	rootId: string,
): WorkflowChain | null {
	const workflowInputs = turn.input.filter((part) => part.mailboxOrigin === "workflow");
	if (!workflowInputs.length) return { id: turn.assistantId, edgeIds: [] };
	if (
		workflowInputs.length > WORKFLOW_TURN_INPUTS ||
		workflowInputs.some((part) => !part.messageId)
	)
		return null;
	const ids = [...new Set(workflowInputs.flatMap((part) => part.messageId ?? []))];
	const rows = tx
		.select({
			chainId: workflowDeliveries.chainId,
			edgeId: workflowDeliveries.edgeId,
			chain: workflowChecks.chainJson,
		})
		.from(workflowDeliveries)
		.innerJoin(workflowChecks, eq(workflowChecks.id, workflowDeliveries.checkId))
		.where(
			and(
				eq(workflowDeliveries.recipientId, turn.narratorId),
				eq(workflowChecks.rootId, rootId),
				inArray(workflowDeliveries.recipientMessageId, ids),
				eq(workflowDeliveries.state, "delivered"),
			),
		)
		.limit(ids.length)
		.all();
	const id = rows[0]?.chainId;
	// 不把来源不明或多条链混合的回复误当成新链；同一链合流时合并已走过的方向。
	if (
		!id ||
		rows.length !== ids.length ||
		rows.some((row) => row.chainId !== id || row.chain?.id !== id)
	)
		return null;
	return {
		id,
		edgeIds: [...new Set(rows.flatMap((row) => [...(row.chain?.edgeIds ?? []), row.edgeId]))],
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

function sourceAuthority(tx: ReadTx, check: DispatchCheck) {
	try {
		const ref = tx
			.select({ id: narratorMessageRefs.id })
			.from(narratorMessageRefs)
			.where(
				and(
					eq(narratorMessageRefs.narratorId, check.narratorId),
					eq(narratorMessageRefs.messageId, check.id),
				),
			)
			.limit(1)
			.get();
		if (!ref) throw new WorkflowDeliveryRevoked();
		const principal = currentCommunicationPrincipalTx(tx, check.actorId);
		const source = localEndpoint(tx, check.narratorId);
		assertCommunicationAccessTx(tx, check.narratorId, principal, "write");
		assertCommunicationCeilingTx(tx, check.narratorId, principal.userId);
		if (getDisabledToolSet(source.traits).has("Send")) throw new WorkflowDeliveryRevoked();
		return { principal, title: source.title };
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
		.select({ id: workflowEdges.id })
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
	if (!route) throw new WorkflowDeliveryRevoked();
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
					sql`length(trim(${workflowEdges.prompt})) > 0`,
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
		return edges.filter((edge) => {
			if (visited.has(edge.id) || (edge.typeId !== null && edge.type === null)) return false;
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
					.select({ prompt: workflowEdges.prompt })
					.from(workflowEdges)
					.where(and(eq(workflowEdges.id, route.id), eq(workflowEdges.revision, route.revision)))
					.get();
				if (!current?.prompt.trim()) return [];
				return [{ ...route, title: title.slice(0, 180), prompt: current.prompt }];
			} catch (error) {
				if (error instanceof WorkflowDeliveryRevoked) return [];
				throw error;
			}
		});
	});
}
