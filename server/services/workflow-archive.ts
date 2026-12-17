import { lstat } from "node:fs/promises";
import { and, eq, sql } from "drizzle-orm";
import { db } from "../db";
import { backgroundTasks, narrators, terminals, workflowMembers } from "../db/schema";
import { localPathSemantics as paths } from "../lib/agent/execution/path-semantics";
import { AppError } from "../lib/errors";
import { eventBus } from "../lib/event-bus";
import { broadcastToNarrator } from "../websocket/narrator-ws";
import { backgroundOccupancyStore } from "./background-occupancy-store";
import { executionPolicyEngine } from "./execution-policy/engine";
import { gitWorkspaceIdentity } from "./git-workspace";
import {
	assertCommunicationAccessTx,
	currentCommunicationPrincipalTx,
} from "./narrator-communication/access";
import { publishCommunicationChanged } from "./narrator-communication/service";
import type { NarratorRecord } from "./narrator-context-blobs";
import { narratorService, type NarratorCreationTransaction as Tx } from "./narrator-service";
import {
	committedNarratorStatusPatch,
	narratorStatusPatchColumns,
	versionNarratorStatusCommit,
} from "./narrator-status-version";
import { syncNarratorProjectLinksSafely } from "./project-index";
import { prepareNarratorArchive } from "./subagent-lifecycle";
import {
	archiveWorkflowCheckout,
	listWorkflowCheckouts,
	removeWorkflowCheckout,
	type WorkflowCheckout,
	type WorkflowRepository,
	workflowConflict,
} from "./workflow-git";
import { advanceWorkflowRevision } from "./workflow-graph";
import { bumpWorkflowEdges } from "./workflow-membership";
import {
	completeWorkflowOperation,
	retryWorkflowPublication,
	workflowUnknown,
} from "./workflow-operations";
import { localWorkspaceContext } from "./workspace-context-service";
import {
	confirmLifecyclePathRemoved,
	revalidateLifecycleTarget,
	withLifecycleContext,
	withProtectionReservation,
	withWorkspaceAdmission,
} from "./worktree-lifecycle-guard";

export type WorkflowMemberRow = typeof workflowMembers.$inferSelect;
type Narrator = NarratorRecord;

export function updateWorkflowMemberState(
	tx: Tx,
	member: WorkflowMemberRow,
	state: WorkflowMemberRow["state"],
) {
	tx.update(workflowMembers)
		.set({ state })
		.where(eq(workflowMembers.narratorId, member.narratorId))
		.run();
	if (member.state === "active" && state !== "active")
		bumpWorkflowEdges(tx, member.rootId, member.narratorId);
	advanceWorkflowRevision(tx, member.rootId);
}

async function assertNoWorkspaceUse(narratorId: string, path: string) {
	const { readQueryFirst } = await import("../db/worker-read");
	const prefix = path.replaceAll("\\", "/").toLowerCase();
	const column = sql`lower(replace(${terminals.cwd}, ${"\\"}, '/'))`;
	const active = await readQueryFirst(
		db
			.select({ id: terminals.id })
			.from(terminals)
			.where(
				sql`${column} = ${prefix} OR substr(${column}, 1, ${prefix.length + 1}) = ${`${prefix}/`}`,
			)
			.limit(1),
		{ executionPolicy: "worker-required", maxRows: 1, timeoutMs: 5000 },
	);
	const background = await readQueryFirst(
		db
			.select({ id: backgroundTasks.id })
			.from(backgroundTasks)
			.where(
				and(
					eq(backgroundTasks.parentNarratorId, narratorId),
					sql`${backgroundTasks.status} in ('running', 'paused')`,
				),
			)
			.limit(1),
		{ executionPolicy: "worker-required", maxRows: 1, timeoutMs: 5000 },
	);
	if (active || background)
		throw workflowConflict(
			"Close terminals and finish background work before continuing",
			"WORKFLOW_BUSY",
		);
}

export async function pathExists(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

interface ChangeInput {
	repo: WorkflowRepository;
	member: WorkflowMemberRow;
	child: Narrator;
	checkouts: WorkflowCheckout[];
	requestId: string;
	fresh: boolean;
	actorId: string;
	signal: AbortSignal;
	authorizeDestination: (path: string) => Promise<void>;
}

async function underRetirementReservation(
	input: ChangeInput,
	checkout: WorkflowCheckout,
	action: () => Promise<void>,
	destination?: string,
) {
	const { repo, child, member, signal } = input;
	await withProtectionReservation(
		[
			{
				path: checkout.path,
				retiringWorkflowNarratorId: child.id,
				workflowRepositoryPath: repo.cwd,
			},
			...(destination ? [{ path: destination, workflowMoveFrom: checkout.path }] : []),
		],
		destination ? "workflow archive" : "workflow remove",
		async () => {
			await revalidateLifecycleTarget(checkout.path);
			if (destination) await revalidateLifecycleTarget(destination);
			await assertNoWorkspaceUse(child.id, checkout.path);
			await input.authorizeDestination(checkout.path);
			if (destination) await input.authorizeDestination(destination);
			await revalidateLifecycleTarget(checkout.path);
			if (destination) await revalidateLifecycleTarget(destination);
			signal.throwIfAborted();
			db.transaction((tx) =>
				updateWorkflowMemberState(tx, member, destination ? "moving" : "removing"),
			);
			publishCommunicationChanged([member.rootId, child.id]);
			await action();
			await confirmLifecyclePathRemoved(checkout.path);
		},
		signal,
		[repo.cwd],
	);
}

function workflowWorkspaceContext(
	repo: WorkflowRepository,
	path: string,
	child: Narrator,
	revision = child.workspaceRevision + 1,
) {
	return localWorkspaceContext(path, revision, child.contextProjectId ?? undefined, {
		workspaceKey: gitWorkspaceIdentity({ deviceId: "local", paths }, path),
		repositoryKey: repo.key,
		rootPath: path,
		repositoryPath: repo.gitDir,
	});
}

type WorkflowWorkspaceContext = ReturnType<typeof workflowWorkspaceContext>;

function workspaceColumns(child: Narrator, context: WorkflowWorkspaceContext) {
	return {
		cwd: context.cwd,
		workspaceContext: context,
		workspaceRevision: context.revision,
		workspaceDirectories: {
			...child.workspaceDirectories,
			local: { cwd: context.cwd, pathFlavor: context.pathFlavor },
		},
		updatedAt: new Date().toISOString(),
	};
}

function publishWorkspaceMove(
	repo: WorkflowRepository,
	child: Narrator,
	context: WorkflowWorkspaceContext,
) {
	executionPolicyEngine.invalidate(child.id);
	broadcastToNarrator(child.id, {
		type: "workspace_context_changed",
		narratorId: child.id,
		previous:
			child.workspaceContext ??
			workflowWorkspaceContext(repo, child.cwd ?? repo.cwd, child, child.workspaceRevision),
		current: context,
	});
}

export async function rebindWorkflowMember(input: {
	repo: WorkflowRepository;
	member: WorkflowMemberRow;
	child: Narrator;
	checkout: WorkflowCheckout;
	actorId: string;
	signal: AbortSignal;
	authorizeDestination: (path: string) => Promise<void>;
}) {
	const { repo, member, child, checkout, actorId, signal } = input;
	const context = workflowWorkspaceContext(repo, checkout.path, child);
	await withLifecycleContext(
		[repo.cwd, checkout.path],
		async () => {
			await input.authorizeDestination(checkout.path);
			const { path } = checkout;
			await withWorkspaceAdmission(
				{ deviceId: "local", path, repositoryKey: repo.key },
				async () => {
					await revalidateLifecycleTarget(path);
					const { closeNarrator, isNarratorActive } = await import("./narrator-session");
					signal.throwIfAborted();
					db.transaction((tx) => {
						const actor = currentCommunicationPrincipalTx(tx, actorId);
						assertCommunicationAccessTx(tx, member.rootId, actor, "write");
						assertCommunicationAccessTx(tx, child.id, actor, "write");
						const updated = tx
							.update(narrators)
							.set(workspaceColumns(child, context))
							.where(
								and(
									eq(narrators.id, child.id),
									eq(narrators.workspaceRevision, child.workspaceRevision),
								),
							)
							.returning({ id: narrators.id })
							.get();
						if (!updated) throw workflowUnknown();
						tx.update(workflowMembers)
							.set({ path, branch: checkout.branch, label: checkout.label, state: "active" })
							.where(eq(workflowMembers.narratorId, child.id))
							.run();
						bumpWorkflowEdges(tx, member.rootId, child.id);
						advanceWorkflowRevision(tx, member.rootId);
					});
					if (isNarratorActive(child.id)) closeNarrator(child.id);
					publishWorkspaceMove(repo, child, context);
				},
			);
		},
		signal,
	);
	await syncNarratorProjectLinksSafely(child.id);
}
export async function archiveWorkflowMember(input: ChangeInput, destination: string) {
	const { repo, member, child, checkouts, requestId, actorId, fresh, signal } = input;
	const checkout = checkouts.find((item) => item.registration === member.registration);
	if (
		!checkout ||
		(fresh && (checkout.archived || member.state !== "active")) ||
		(!fresh && (!checkout.archived || !paths.equals(checkout.path, destination)))
	)
		throw workflowUnknown();
	if (!fresh && (await pathExists(member.path))) throw workflowUnknown();
	if (fresh) {
		if (
			checkout.locked ||
			!paths.equals(checkout.path, member.path) ||
			(await pathExists(destination))
		) {
			throw workflowConflict(
				"Worktree is locked, has moved, or the destination exists",
				"WORKFLOW_GIT_PATH_CHANGED",
			);
		}
		try {
			await underRetirementReservation(
				input,
				checkout,
				async () => {
					await archiveWorkflowCheckout(repo, checkout, destination, signal);
				},
				destination,
			);
		} catch (error) {
			const stillThere = await listWorkflowCheckouts(repo, AbortSignal.timeout(5000)).then(
				(items) =>
					items.some(
						(item) =>
							item.registration === member.registration && paths.equals(item.path, member.path),
					),
				() => false,
			);
			if (stillThere && !(await pathExists(destination))) {
				db.transaction((tx) =>
					updateWorkflowMemberState(tx, { ...member, state: "moving" }, "active"),
				);
				publishCommunicationChanged([member.rootId, child.id]);
			}
			throw error;
		}
	} else {
		await input.authorizeDestination(destination);
	}
	await prepareNarratorArchive(child);
	const context = workflowWorkspaceContext(repo, destination, child);
	const updated = db.transaction((tx) => {
		const actor = currentCommunicationPrincipalTx(tx, actorId);
		assertCommunicationAccessTx(tx, member.rootId, actor, "write");
		assertCommunicationAccessTx(tx, child.id, actor, "write");
		tx.update(workflowMembers)
			.set({ state: "archived", path: destination, branch: checkout.branch, label: checkout.label })
			.where(eq(workflowMembers.narratorId, child.id))
			.run();
		const row = tx
			.update(narrators)
			.set({
				...workspaceColumns(child, context),
				status: "archived",
				errorMessage: null,
				errorRetryable: null,
				substatus: "[]",
			})
			.where(
				and(eq(narrators.id, child.id), eq(narrators.workspaceRevision, child.workspaceRevision)),
			)
			.returning(narratorStatusPatchColumns)
			.get();
		if (!row) throw workflowUnknown();
		advanceWorkflowRevision(tx, member.rootId);
		completeWorkflowOperation(tx, requestId, child.id);
		return versionNarratorStatusCommit(row);
	});
	publishWorkspaceMove(repo, child, context);
	backgroundOccupancyStore.refreshNarrator(child.id);
	eventBus.emit({ type: "narrator:status_changed", narratorId: child.id, status: "archived" });
	if (updated)
		broadcastToNarrator(child.id, {
			type: "status_change",
			narratorId: child.id,
			...(await committedNarratorStatusPatch(child.id, updated)),
		});
	await syncNarratorProjectLinksSafely(child.id);
}

export async function removeWorkflowMember(input: ChangeInput) {
	const { repo, member, child, checkouts, requestId, actorId, fresh, signal } = input;
	if (child.status !== "archived" || (member.state !== "archived" && member.state !== "removing")) {
		throw workflowConflict(
			"Only archived workflow worktrees can be deleted",
			"WORKFLOW_MEMBER_INACTIVE",
		);
	}
	const checkout = checkouts.find((item) => item.registration === member.registration);
	if (fresh) {
		if (!checkout?.archived || checkout.locked || !paths.equals(checkout.path, member.path)) {
			throw workflowConflict("Archived worktree is missing or locked", "WORKFLOW_GIT_PATH_CHANGED");
		}
		await underRetirementReservation(input, checkout, () =>
			removeWorkflowCheckout(repo, checkout, signal),
		);
	} else {
		if (checkout || (await pathExists(member.path))) throw workflowUnknown();
		retryWorkflowPublication(requestId);
	}
	const actor = currentCommunicationPrincipalTx(db, actorId);
	assertCommunicationAccessTx(db, member.rootId, actor, "write");
	assertCommunicationAccessTx(db, child.id, actor, "write");
	await narratorService.remove(child.id, requestId);
	db.transaction((tx) => {
		completeWorkflowOperation(tx, requestId, child.id);
		advanceWorkflowRevision(tx, member.rootId);
	});
}

export function workflowChangeDefinitelyDidNotRun(error: unknown): boolean {
	return (
		error instanceof AppError &&
		["WORKFLOW_WORKTREE_DIRTY", "RESOURCE_PROTECTED", "RESOURCE_PROTECTION_UNAVAILABLE"].includes(
			error.code,
		)
	);
}
