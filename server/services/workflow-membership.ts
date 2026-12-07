import { join } from "node:path";
import { WORKFLOW_WORKTREE_DIR, type WorkflowMembership } from "@shared/workflow";
import { and, eq, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { activeDatabaseBackend, db } from "../db";
import {
	narrators,
	workflowEdges,
	workflowMembers,
	workflowOperations,
	workflows,
} from "../db/schema";
import { localPathSemantics } from "../lib/agent/execution/path-semantics";
import { AppError } from "../lib/errors";
import type { CommunicationExecutor } from "./narrator-communication/store";

type ReadTx = Pick<CommunicationExecutor, "select">;
const targetMember = alias(workflowMembers, "workflow_target_member");
const rootNarrator = alias(narrators, "workflow_root_narrator");

export function getWorkflowMembership(id: string, tx: ReadTx = db): WorkflowMembership | null {
	if (activeDatabaseBackend !== "sqlite") return null;
	const row = tx
		.select({ rootId: workflowMembers.rootId })
		.from(workflowMembers)
		.where(eq(workflowMembers.narratorId, id))
		.get();
	return row ? { rootId: row.rootId, role: id === row.rootId ? "root" : "worktree" } : null;
}

export function isWorkflowChild(id: string): boolean {
	return getWorkflowMembership(id)?.role === "worktree";
}

export function assertWorkflowWorkspaceFixed(id: string): void {
	if (getWorkflowMembership(id)) {
		throw new AppError("Manage workflow directories from the workflow", 409, "WORKFLOW_MANAGED");
	}
}

export function assertOrdinaryWorktreePath(path: string, repositoryKey: string): void {
	if (activeDatabaseBackend !== "sqlite") return;
	const workflow = db
		.select({ root: workflows.repositoryPath })
		.from(workflows)
		.where(eq(workflows.repositoryKey, repositoryKey))
		.get();
	if (workflow && localPathSemantics.contains(join(workflow.root, WORKFLOW_WORKTREE_DIR), path)) {
		throw new AppError("Manage this directory from the workflow", 409, "WORKFLOW_MANAGED");
	}
}

export function assertWorkflowArchiveAllowed(id: string): void {
	if (isWorkflowChild(id)) {
		throw new AppError("Manage workflow worktrees from the workflow", 409, "WORKFLOW_MANAGED");
	}
}

export function assertWorkflowDeleteAllowed(
	id: string,
	removalRequestId?: string,
	tx: ReadTx = db,
): void {
	const member = getWorkflowMembership(id, tx);
	if (!member) return;
	if (member.role === "worktree") {
		if (
			removalRequestId &&
			tx
				.select({ id: workflowOperations.id })
				.from(workflowOperations)
				.innerJoin(workflowMembers, eq(workflowMembers.narratorId, workflowOperations.resultId))
				.where(
					and(
						eq(workflowOperations.id, removalRequestId),
						eq(workflowOperations.kind, "remove"),
						eq(workflowOperations.state, "pending"),
						eq(workflowMembers.narratorId, id),
						eq(workflowMembers.state, "removing"),
					),
				)
				.get()
		)
			return;
		throw new AppError("Manage workflow worktrees from the workflow", 409, "WORKFLOW_MANAGED");
	}
	if (
		tx
			.select({ id: workflowMembers.narratorId })
			.from(workflowMembers)
			.where(and(eq(workflowMembers.rootId, id), ne(workflowMembers.narratorId, id)))
			.limit(1)
			.get()
	) {
		throw new AppError(
			"Remove workflow worktrees before deleting the workflow",
			409,
			"WORKFLOW_HAS_MEMBERS",
		);
	}
}

export function bumpWorkflowEdges(
	tx: Pick<CommunicationExecutor, "update">,
	rootId: string,
	memberId?: string,
): void {
	tx.update(workflowEdges)
		.set({ revision: sql`${workflowEdges.revision} + 1` })
		.where(
			and(
				eq(workflowEdges.rootId, rootId),
				memberId
					? or(eq(workflowEdges.fromId, memberId), eq(workflowEdges.toId, memberId))
					: undefined,
			),
		)
		.run();
}

export function workflowDirectionTx(tx: ReadTx, fromId: string, toId: string): boolean | undefined {
	const result = tx
		.select({
			fromState: workflowMembers.state,
			toState: targetMember.state,
			rootStatus: rootNarrator.status,
			gitState: workflows.gitState,
			edgeId: workflowEdges.id,
		})
		.from(workflowMembers)
		.innerJoin(
			targetMember,
			and(eq(targetMember.narratorId, toId), eq(targetMember.rootId, workflowMembers.rootId)),
		)
		.innerJoin(workflows, eq(workflows.rootId, workflowMembers.rootId))
		.innerJoin(rootNarrator, eq(rootNarrator.id, workflows.rootId))
		.leftJoin(
			workflowEdges,
			and(
				eq(workflowEdges.fromId, fromId),
				eq(workflowEdges.toId, toId),
				eq(workflowEdges.rootId, workflows.rootId),
			),
		)
		.where(eq(workflowMembers.narratorId, fromId))
		.get();
	if (!result) return undefined;
	return (
		fromId !== toId &&
		!!result.edgeId &&
		result.fromState === "active" &&
		result.toState === "active" &&
		result.rootStatus !== "archived" &&
		result.gitState === "ready"
	);
}
