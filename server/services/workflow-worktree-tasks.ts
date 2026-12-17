import {
	type WorkflowWorktreeInput,
	type WorkflowWorktreeTask,
	type WorkflowWorktreeTaskFailure,
	type WorkflowWorktreeTaskInput,
	workflowDefaultInheritedConfig,
	workflowWorktreeTaskRunningStatuses,
} from "@shared/workflow";
import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { db } from "../db";
import { narrators, workflowWorktreeTasks as tasks, workflows } from "../db/schema";
import { AppError, NotFoundError } from "../lib/errors";
import { generateId } from "../lib/id";
import type { NarratorPrincipal } from "./narrator-acl";
import {
	assertCommunicationAccessTx,
	currentCommunicationPrincipalTx,
} from "./narrator-communication/access";
import type { NarratorCreationTransaction as Tx } from "./narrator-service";
import { workflowConflict } from "./workflow-git";
import { assertWorkflowMemberTx, requireWorkflowBackend } from "./workflow-graph";
import { getWorkflowOperation, workflowProposal } from "./workflow-operations";

export type WorkflowWorktreeTaskRow = typeof tasks.$inferSelect;
type Reader = Pick<Tx, "select" | "all">;
type TaskChange = Partial<
	Pick<
		WorkflowWorktreeTaskRow,
		| "status"
		| "branch"
		| "failure"
		| "createdId"
		| "options"
		| "requirement"
		| "queueEpoch"
		| "queuedAt"
		| "attempt"
	>
>;
const running = workflowWorktreeTaskRunningStatuses;
const unfinished = [...running, "unknown"] as const;
const maximumWorkflowJobs = 8;
const maximumQueueJobs = 64;
const maximumTaskReceipts = 512;
const recentTaskLimit = 20;
const taskColumns = {
	id: tasks.id,
	status: tasks.status,
	sourceId: tasks.sourceId,
	title: tasks.title,
	branch: tasks.branch,
	createdId: tasks.createdId,
	failure: tasks.failure,
	updatedAt: tasks.updatedAt,
	canReplay: sql<number>`${tasks.options} is not null`,
	hasRequirement: sql<number>`${tasks.requirement} is not null`,
};

function requireScope(tx: Reader, rootId: string, userId: string, need: "read" | "write") {
	const actor = currentCommunicationPrincipalTx(tx, userId);
	assertCommunicationAccessTx(tx, rootId, actor, need);
	if (
		!tx.select({ id: workflows.rootId }).from(workflows).where(eq(workflows.rootId, rootId)).get()
	) {
		throw new NotFoundError("Workflow", rootId);
	}
	return actor;
}

function requireSource(tx: Reader, rootId: string, sourceId: string, actor: NarratorPrincipal) {
	assertWorkflowMemberTx(tx, rootId, rootId, true);
	assertCommunicationAccessTx(tx, sourceId, actor, "write");
	assertWorkflowMemberTx(tx, rootId, sourceId, true);
}

function ownedTask(rootId: string, id: string, actorId: string) {
	return and(eq(tasks.rootId, rootId), eq(tasks.id, id), eq(tasks.actorId, actorId));
}

function taskView(
	tx: Reader,
	actor: NarratorPrincipal,
	row: Omit<WorkflowWorktreeTask, "canRetry" | "canSetBranch"> & {
		canReplay: number;
		hasRequirement: number;
	},
): WorkflowWorktreeTask {
	const { canReplay, hasRequirement, ...snapshot } = row;
	if (snapshot.createdId) {
		try {
			assertCommunicationAccessTx(tx, snapshot.createdId, actor, "read");
		} catch (error) {
			if (!(error instanceof NotFoundError)) throw error;
			snapshot.createdId = null;
		}
	}
	return {
		...snapshot,
		canRetry:
			!!canReplay &&
			(row.branch !== null || !!hasRequirement) &&
			(row.status === "unknown" || row.status === "failed"),
		canSetBranch: row.status === "failed" && row.branch === null && !!hasRequirement && !!canReplay,
	};
}

function readOwnedTask(
	tx: Reader,
	rootId: string,
	id: string,
	actor: NarratorPrincipal,
): WorkflowWorktreeTask {
	const row = tx
		.select(taskColumns)
		.from(tasks)
		.where(ownedTask(rootId, id, actor.userId))
		.get();
	if (!row) throw new NotFoundError("Worktree task", id);
	return taskView(tx, actor, row);
}

export function readWorkflowWorktreeTask(rootId: string, id: string, actor: NarratorPrincipal) {
	requireWorkflowBackend();
	return readOwnedTask(db, rootId, id, requireScope(db, rootId, actor.userId, "read"));
}

export function listWorkflowWorktreeTasks(
	rootId: string,
	actor: NarratorPrincipal,
): WorkflowWorktreeTask[] {
	requireWorkflowBackend();
	const current = requireScope(db, rootId, actor.userId, "read");
	const scope = and(eq(tasks.rootId, rootId), eq(tasks.actorId, current.userId));
	const active = db
		.select(taskColumns)
		.from(tasks)
		.where(and(scope, inArray(tasks.status, unfinished)))
		.orderBy(desc(tasks.updatedAt), desc(tasks.id))
		.limit(maximumWorkflowJobs)
		.all();
	const recent = db
		.select(taskColumns)
		.from(tasks)
		.where(and(scope, inArray(tasks.status, ["succeeded", "failed"])))
		.orderBy(desc(tasks.updatedAt), desc(tasks.id))
		.limit(recentTaskLimit)
		.all();
	return [...active, ...recent].map((row) => taskView(db, current, row));
}

function requireQueueCapacity(tx: Reader, rootId: string, ownId?: string) {
	const active = tx
		.select({ id: tasks.id })
		.from(tasks)
		.where(
			and(
				eq(tasks.rootId, rootId),
				inArray(tasks.status, unfinished),
				ownId ? ne(tasks.id, ownId) : undefined,
			),
		)
		.limit(maximumWorkflowJobs)
		.all();
	const global = tx
		.select({ id: tasks.id })
		.from(tasks)
		.where(inArray(tasks.status, running))
		.limit(maximumQueueJobs)
		.all();
	if (active.length >= maximumWorkflowJobs || global.length >= maximumQueueJobs) {
		throw workflowConflict("Worktree creation queue is full", "WORKFLOW_WORKTREE_QUEUE_FULL");
	}
}

export function enqueueWorkflowWorktreeTask(
	rootId: string,
	input: WorkflowWorktreeTaskInput,
	candidate: NarratorPrincipal,
	epoch: string,
) {
	requireWorkflowBackend();
	const { requestId, sourceId, requirement, ...requested } = input;
	const options = {
		...requested,
		inheritConfig: requested.inheritConfig ?? [...workflowDefaultInheritedConfig],
	};
	const proposal = workflowProposal([sourceId, requirement, options]);
	return db.transaction((tx) => {
		const actor = requireScope(tx, rootId, candidate.userId, "write");
		const existing = tx
			.select({ actorId: tasks.actorId, rootId: tasks.rootId, proposal: tasks.proposal })
			.from(tasks)
			.where(eq(tasks.id, requestId))
			.get();
		if (existing) {
			if (existing.actorId !== actor.userId || existing.rootId !== rootId)
				throw new NotFoundError("Worktree task", requestId);
			if (existing.proposal !== proposal)
				throw workflowConflict(
					"Request ID belongs to another proposal",
					"WORKFLOW_REQUEST_CONFLICT",
				);
			return readOwnedTask(tx, rootId, requestId, actor);
		}
		requireSource(tx, rootId, sourceId, actor);
		requireQueueCapacity(tx, rootId);
		const receipts = tx
			.select({ id: tasks.id })
			.from(tasks)
			.where(eq(tasks.rootId, rootId))
			.limit(maximumTaskReceipts)
			.all();
		if (receipts.length >= maximumTaskReceipts)
			throw workflowConflict("Worktree task receipt limit reached", "WORKFLOW_LIMIT");
		const now = new Date().toISOString();
		tx.insert(tasks)
			.values({
				id: requestId,
				rootId,
				sourceId,
				actorId: actor.userId,
				operationId: generateId(),
				proposal,
				options,
				requirement,
				title: options.title,
				queueEpoch: epoch,
				queuedAt: now,
				updatedAt: now,
			})
			.run();
		return readOwnedTask(tx, rootId, requestId, actor);
	});
}

const taskNotRetryable = () =>
	workflowConflict(
		"This worktree task cannot be retried with these parameters",
		"WORKFLOW_WORKTREE_TASK_NOT_RETRYABLE",
	);

export function retryWorkflowWorktreeTask(
	rootId: string,
	id: string,
	candidate: NarratorPrincipal,
	epoch: string,
	branch?: string,
) {
	requireWorkflowBackend();
	return db.transaction((tx) => {
		const actor = requireScope(tx, rootId, candidate.userId, "write");
		const row = tx
			.select()
			.from(tasks)
			.where(ownedTask(rootId, id, actor.userId))
			.get();
		if (!row) throw new NotFoundError("Worktree task", id);
		if (branch !== undefined && row.branch === branch) return readOwnedTask(tx, rootId, id, actor);
		if (row.status !== "unknown" && row.status !== "failed") {
			if (branch !== undefined && row.branch !== branch) throw taskNotRetryable();
			return readOwnedTask(tx, rootId, id, actor);
		}
		if (!row.options || (branch !== undefined && (row.branch !== null || !row.requirement)))
			throw taskNotRetryable();
		requireSource(tx, rootId, row.sourceId, actor);
		requireQueueCapacity(tx, rootId, id);
		changeTask(tx, row, {
			...(branch === undefined ? {} : { branch, requirement: null }),
			status: "queued",
			failure: null,
			queueEpoch: epoch,
			queuedAt: new Date().toISOString(),
		});
		return readOwnedTask(tx, rootId, id, actor);
	});
}

function changeTask(tx: Pick<Tx, "update">, job: WorkflowWorktreeTaskRow, change: TaskChange) {
	return tx
		.update(tasks)
		.set({ ...change, updatedAt: new Date().toISOString() })
		.where(and(eq(tasks.id, job.id), eq(tasks.status, job.status), eq(tasks.attempt, job.attempt)))
		.returning()
		.get();
}

export function freezeWorkflowWorktreeBranch(job: WorkflowWorktreeTaskRow, branch: string) {
	return changeTask(db, job, { branch, requirement: null, status: "creating" });
}

export function failWorkflowWorktreeNaming(
	job: WorkflowWorktreeTaskRow,
	failure: WorkflowWorktreeTaskFailure,
) {
	changeTask(db, job, { status: "failed", failure });
}

export function workflowWorktreeCreationInput(
	job: WorkflowWorktreeTaskRow,
): WorkflowWorktreeInput | null {
	return job.branch && job.options
		? { ...job.options, sourceId: job.sourceId, branch: job.branch, requestId: job.operationId }
		: null;
}

function recordedOutcome(
	tx: Reader,
	job: WorkflowWorktreeTaskRow,
	failure: WorkflowWorktreeTaskFailure,
): TaskChange | undefined {
	const input = workflowWorktreeCreationInput(job);
	if (!input) return { status: "unknown" };
	try {
		const receipt = getWorkflowOperation(
			job.operationId,
			job.actorId,
			job.rootId,
			"add",
			workflowProposal([job.rootId, input]),
			tx,
		);
		if (!receipt) return;
		if (receipt.state === "succeeded" && receipt.resultId) {
			const child = tx
				.select({ id: narrators.id })
				.from(narrators)
				.where(eq(narrators.id, receipt.resultId))
				.get();
			return { status: "succeeded", options: null, failure: null, createdId: child?.id ?? null };
		}
		if (receipt.state === "failed") return { status: "failed", options: null, failure };
		return { status: "unknown", failure: null };
	} catch (error) {
		if (!(error instanceof AppError) || error.code !== "WORKFLOW_REQUEST_CONFLICT") throw error;
		return { status: "unknown", options: null, failure: null };
	}
}

export function settleWorkflowWorktreeCreation(
	job: WorkflowWorktreeTaskRow,
	failure?: WorkflowWorktreeTaskFailure,
) {
	db.transaction((tx) =>
		changeTask(
			tx,
			job,
			recordedOutcome(tx, job, failure ?? "creation_failed") ??
				(failure ? { status: "failed", failure } : { status: "unknown" }),
		),
	);
}

export function claimWorkflowWorktreeTask(
	epoch: string,
	resumePending: boolean,
): WorkflowWorktreeTaskRow | true | null {
	return db.transaction((tx) => {
		const orphan = tx
			.select()
			.from(tasks)
			.where(inArray(tasks.status, ["naming", "creating"]))
			.orderBy(asc(tasks.queuedAt), asc(tasks.id))
			.limit(1)
			.get();
		if (orphan) {
			const interrupted = { status: "failed", failure: "interrupted" } as const;
			const change =
				orphan.status === "naming"
					? interrupted
					: (recordedOutcome(tx, orphan, "creation_failed") ??
						(resumePending ? ({ status: "queued", queueEpoch: epoch } as const) : interrupted));
			changeTask(tx, orphan, change);
			return true;
		}
		const job = tx
			.select()
			.from(tasks)
			.where(eq(tasks.status, "queued"))
			.orderBy(asc(tasks.queuedAt), asc(tasks.id))
			.limit(1)
			.get();
		if (!job) return null;
		if (!resumePending && job.queueEpoch !== epoch) {
			changeTask(tx, job, { status: "failed", failure: "interrupted" });
			return true;
		}
		return (
			changeTask(tx, job, {
				status: job.branch ? "creating" : "naming",
				attempt: job.attempt + 1,
				queueEpoch: epoch,
			}) ?? null
		);
	});
}
