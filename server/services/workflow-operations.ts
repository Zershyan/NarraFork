import { createHash } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db";
import { workflowOperations } from "../db/schema";
import type { NarratorCreationTransaction as Tx } from "./narrator-service";
import { workflowConflict } from "./workflow-git";

type Operation = typeof workflowOperations.$inferSelect;
type Kind = Operation["kind"];
const MAX_OPERATIONS = 512;

export function workflowProposal(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function getWorkflowOperation(
	id: string,
	actorId: string,
	scopeKey: string,
	kind: Kind,
	proposal: string,
	tx: Pick<Tx, "select"> = db,
) {
	const prior = tx.select().from(workflowOperations).where(eq(workflowOperations.id, id)).get();
	if (
		prior &&
		(prior.actorId !== actorId ||
			prior.scopeKey !== scopeKey ||
			prior.kind !== kind ||
			prior.proposal !== proposal)
	) {
		throw workflowConflict(
			"Request ID belongs to another workflow operation",
			"WORKFLOW_REQUEST_CONFLICT",
		);
	}
	return prior;
}

export function completedWorkflowAdd(rootId: string, requestId: string, childId: string): boolean {
	return !!db
		.select({ id: workflowOperations.id })
		.from(workflowOperations)
		.where(
			and(
				eq(workflowOperations.id, requestId),
				eq(workflowOperations.scopeKey, rootId),
				eq(workflowOperations.kind, "add"),
				eq(workflowOperations.state, "succeeded"),
				eq(workflowOperations.resultId, childId),
			),
		)
		.get();
}

export function claimWorkflowOperation(input: {
	id: string;
	actorId: string;
	kind: Kind;
	scopeKey: string;
	proposal: string;
	resultId?: string;
}): { row: Operation; fresh: boolean } {
	return db.transaction((tx) => {
		const { id, actorId, scopeKey, kind, proposal } = input;
		const prior = getWorkflowOperation(id, actorId, scopeKey, kind, proposal, tx);
		if (prior) return { row: prior, fresh: false };
		const total =
			tx
				.select({ n: sql<number>`count(*)` })
				.from(workflowOperations)
				.where(eq(workflowOperations.scopeKey, input.scopeKey))
				.get()?.n ?? 0;
		if (total >= MAX_OPERATIONS) {
			throw workflowConflict("Workflow operation receipt limit reached", "WORKFLOW_LIMIT");
		}
		const row = tx
			.insert(workflowOperations)
			.values({ ...input, createdAt: new Date().toISOString() })
			.returning()
			.get();
		return { row, fresh: true };
	});
}

export function completeWorkflowOperation(
	tx: Pick<Tx, "update">,
	requestId: string,
	resultId: string,
) {
	tx.update(workflowOperations)
		.set({ state: "succeeded", resultId })
		.where(
			and(
				eq(workflowOperations.id, requestId),
				inArray(workflowOperations.state, ["pending", "unknown"]),
			),
		)
		.run();
}

export function retryWorkflowPublication(id: string): void {
	db.update(workflowOperations)
		.set({ state: "pending" })
		.where(and(eq(workflowOperations.id, id), eq(workflowOperations.state, "unknown")))
		.run();
}

export function failWorkflowOperation(id: string, state: "failed" | "unknown"): void {
	db.update(workflowOperations)
		.set({ state })
		.where(and(eq(workflowOperations.id, id), eq(workflowOperations.state, "pending")))
		.run();
}

export function workflowUnknown() {
	return workflowConflict(
		"Git changed or the operation outcome is uncertain; refresh and retry the same request",
		"WORKFLOW_OPERATION_UNKNOWN",
	);
}

export function workflowRequestFailed() {
	return workflowConflict(
		"This request ended without applying the operation; use a new request",
		"WORKFLOW_REQUEST_FAILED",
	);
}
