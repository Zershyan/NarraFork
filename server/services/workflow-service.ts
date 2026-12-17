import { realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { FOLLOW_PARENT_MODEL } from "@shared/model-inheritance";
import {
	WORKFLOW_LIMITS as L,
	WORKFLOW_ARCHIVE_DIR,
	WORKFLOW_WORKTREE_DIR,
	type WorkflowBranchNamingInput,
	type WorkflowCreateInput,
	type WorkflowCreateResult,
	type WorkflowDirectoryState,
	type WorkflowWorktreeInput,
	type WorkflowWorktreeResult,
} from "@shared/workflow";
import { and, eq, ne } from "drizzle-orm";
import { db } from "../db";
import { narrators, workflowMembers, workflows } from "../db/schema";
import { localPathSemantics as paths } from "../lib/agent/execution/path-semantics";
import { AppError, NotFoundError, ValidationError } from "../lib/errors";
import { hotSafe } from "../lib/hot-safe";
import { generateId } from "../lib/id";
import { logger } from "../lib/logger";
import { normalizeAutoModelValueForSave } from "../lib/settings";
import { getExecutionOwner } from "./agent-runtime/ownership";
import {
	authorizeGitDestinationForPrincipal,
	authorizeGitTargetForPrincipal,
	requireReadyGitTarget,
} from "./git-workspace-access";
import { loadNarratorForAccess, type NarratorPrincipal } from "./narrator-acl";
import {
	assertCommunicationAccessTx,
	currentCommunicationPrincipalTx,
} from "./narrator-communication/access";
import { publishCommunicationChanged } from "./narrator-communication/service";
import { narratorService } from "./narrator-service";
import { withNarratorMutationAdmission } from "./narrator-session-state";
import { loadProjectForAccess } from "./project-acl";
import { resolveProjectForDirectory } from "./project-index";
import {
	archiveWorkflowMember,
	pathExists,
	rebindWorkflowMember,
	removeWorkflowMember,
	updateWorkflowMemberState,
	workflowChangeDefinitelyDidNotRun,
} from "./workflow-archive";
import {
	addWorkflowCheckout,
	availableWorkflowBranchName,
	canonicalWorkflowDirectory,
	cloneWorkflowRepository,
	directoryIsEmpty,
	ensureWorkflowIgnore,
	inspectWorkflowDirectory,
	listWorkflowBranches,
	listWorkflowCheckouts,
	readWorkflowBranchNamingEvidence,
	readWorkflowRepository,
	requireWorkflowDevice,
	unlockWorkflowAttachment,
	validateWorkflowGitUrl,
	type WorkflowCheckout,
	type WorkflowRepository,
	workflowCheckoutPath,
	workflowCheckoutReceipt,
	workflowConflict,
} from "./workflow-git";
import {
	advanceWorkflowRevision,
	assertWorkflowMemberTx,
	readWorkflowGraph,
	requireWorkflowBackend,
	workflowSourceModelOf,
} from "./workflow-graph";
import { inheritWorkflowHistory } from "./workflow-history";
import { bumpWorkflowEdges } from "./workflow-membership";
import {
	claimWorkflowOperation,
	completedWorkflowAdd,
	completeWorkflowOperation,
	failWorkflowOperation,
	getWorkflowOperation,
	workflowProposal,
	workflowRequestFailed,
	workflowUnknown,
} from "./workflow-operations";
import {
	prepareWorkflowSessionInheritance,
	type WorkflowSessionInheritance,
} from "./workflow-session-inheritance";
import { enqueueWorkflowSummary, wakeWorkflowSummaryQueue } from "./workflow-summary";
import { withWorkspaceRepositoryLock } from "./workspace-context-service";
import {
	generateWorkflowBranchName,
	requestWorkflowBranchCandidate,
	WorktreeBranchNameError,
	workflowBranchNamingGuide,
} from "./worktree-branch-naming";
import { revalidateLifecycleTarget, withLifecycleContext } from "./worktree-lifecycle-guard";

type Narrator = import("./narrator-context-blobs").NarratorRecord;
const refreshTimes = hotSafe("narrafork.workflow-refresh-times", () => new Map<string, number>());
const MAX_REFRESH_KEYS = 128;
const DISCOVERY_TTL = 10_000;

async function authorizeDirectory(
	cwd: string,
	actor: NarratorPrincipal,
	signal: AbortSignal,
	explicitId?: string,
) {
	const found = await resolveProjectForDirectory(cwd, actor.userId, { create: false });
	const actualId = found.kind === "project" ? found.projectId : undefined;
	if (actualId) await loadProjectForAccess(actualId, actor, "write", { signal });
	if (explicitId && explicitId !== actualId) {
		await loadProjectForAccess(explicitId, actor, "write", { signal });
		throw new ValidationError(
			"Workflow directory is outside the selected project",
			"WORKFLOW_PROJECT_MISMATCH",
		);
	}
	return actualId;
}

export async function workflowDirectoryState(
	cwd: string,
	deviceId: string | undefined,
	actor: NarratorPrincipal,
	signal: AbortSignal,
): Promise<WorkflowDirectoryState> {
	if (deviceId && deviceId !== "local") return "unsupported";
	requireWorkflowBackend();
	const canonical = await canonicalWorkflowDirectory(cwd);
	if (!canonical) return "not_directory";
	await authorizeDirectory(canonical, actor, signal);
	return (await inspectWorkflowDirectory(canonical, signal)).state;
}

function createResult(
	row: Pick<Narrator, "id" | "title" | "status" | "cwd">,
): WorkflowCreateResult {
	return {
		id: row.id,
		title: row.title ?? row.id,
		cwd: row.cwd ?? "",
		status: row.status,
		workflow: { rootId: row.id, role: "root" },
	};
}

function requireUnusedRepository(repo: WorkflowRepository) {
	if (
		db
			.select({ id: workflows.rootId })
			.from(workflows)
			.where(eq(workflows.repositoryKey, repo.key))
			.get()
	) {
		throw workflowConflict("This Git repository already has a workflow", "WORKFLOW_EXISTS");
	}
}

export async function createWorkflow(
	input: WorkflowCreateInput,
	candidate: NarratorPrincipal,
	signal: AbortSignal,
) {
	requireWorkflowBackend();
	requireWorkflowDevice(input.deviceId);
	const actor = currentCommunicationPrincipalTx(db, candidate.userId);
	const cwd = await canonicalWorkflowDirectory(input.cwd);
	if (!cwd)
		throw new ValidationError("Select an existing directory", "WORKFLOW_DIRECTORY_REQUIRED");
	const projectId = await authorizeDirectory(cwd, actor, signal, input.contextProjectId);
	const url = input.gitUrl ? validateWorkflowGitUrl(input.gitUrl) : undefined;
	const scopeKey = `directory:${paths.identityKey(cwd)}`;
	const proposal = workflowProposal([
		scopeKey,
		url,
		input.title,
		input.model,
		input.startInPlanMode,
		input.contextProjectId,
	]);
	return withWorkspaceRepositoryLock(scopeKey, async () => {
		const ready = await inspectWorkflowDirectory(cwd, signal);
		const op = claimWorkflowOperation({
			id: input.requestId,
			actorId: actor.userId,
			kind: "create",
			scopeKey,
			proposal,
		});
		if (!op.fresh) {
			if (op.row.state === "succeeded" && op.row.resultId) {
				return createResult(
					await loadNarratorForAccess(op.row.resultId, actor, "read", { signal }),
				);
			}
			if (op.row.state === "failed") throw workflowRequestFailed();
			throw workflowUnknown();
		}
		let cloneDispatched = false;
		try {
			let repository = ready.repo;
			if (url) {
				if (ready.state !== "empty")
					throw new ValidationError(
						"Cloning requires an empty directory",
						"WORKFLOW_CLONE_REQUIRES_EMPTY",
					);
				repository = await withLifecycleContext(
					[cwd],
					() =>
						cloneWorkflowRepository(cwd, url, signal, async () => {
							await revalidateLifecycleTarget(cwd);
							cloneDispatched = true;
						}),
					signal,
				);
			} else if (!repository) {
				throw new ValidationError(
					"Select a Git root or provide an address for an empty directory",
					"WORKFLOW_REPOSITORY_REQUIRED",
				);
			}
			const bound = repository;
			const session = await withWorkspaceRepositoryLock(bound.key, async () => {
				requireUnusedRepository(bound);
				await ensureWorkflowIgnore(bound);
				const checkouts = await listWorkflowCheckouts(bound, signal);
				const contextProjectId = await authorizeDirectory(cwd, actor, signal, projectId);
				const narrator = await narratorService.create(
					{
						cwd,
						contextProjectId,
						ownerUserId: actor.userId,
						title: input.title ?? basename(cwd),
						model: normalizeAutoModelValueForSave(input.model),
						startInPlanMode: input.startInPlanMode,
					},
					{
						signal,
						inTransaction: (tx, row) => {
							tx.insert(workflows)
								.values({ rootId: row.id, repositoryKey: bound.key, repositoryPath: cwd })
								.run();
							tx.insert(workflowMembers)
								.values({ narratorId: row.id, rootId: row.id, path: cwd })
								.run();
							completeWorkflowOperation(tx, input.requestId, row.id);
						},
					},
				);
				try {
					await reconcileCheckouts(narrator, bound, checkouts, actor, signal);
				} catch (error) {
					markGitUnavailable(narrator.id);
					logger.warn("Workflow checkout discovery is incomplete", {
						rootId: narrator.id,
						error: String(error),
					});
				}
				return narrator;
			});
			return createResult(session);
		} catch (error) {
			const empty =
				cloneDispatched &&
				!signal.aborted &&
				(await canonicalWorkflowDirectory(cwd).catch(() => null)) === cwd &&
				(await directoryIsEmpty(cwd).catch(() => false));
			failWorkflowOperation(input.requestId, cloneDispatched && !empty ? "unknown" : "failed");
			throw error;
		}
	});
}

function membersOf(rootId: string) {
	return db
		.select()
		.from(workflowMembers)
		.where(eq(workflowMembers.rootId, rootId))
		.limit(L.members + 1)
		.all();
}

function findMember(rootId: string, id: string) {
	const row = db
		.select()
		.from(workflowMembers)
		.where(and(eq(workflowMembers.rootId, rootId), eq(workflowMembers.narratorId, id)))
		.get();
	if (!row) throw new NotFoundError("Workflow member", id);
	return row;
}

async function loadRoot(rootId: string, candidate: NarratorPrincipal, signal: AbortSignal) {
	const actor = currentCommunicationPrincipalTx(db, candidate.userId);
	const root = await loadNarratorForAccess(rootId, actor, "write", { signal });
	const workflow = db.select().from(workflows).where(eq(workflows.rootId, rootId)).get();
	if (!workflow) throw new NotFoundError("Workflow", rootId);
	if (root.status === "archived")
		throw workflowConflict("Workflow is archived", "WORKFLOW_MEMBER_INACTIVE");
	return { root, workflow, actor };
}

type Root = Awaited<ReturnType<typeof loadRoot>>;

async function authorizeWorkflowRepository(binding: Root, signal: AbortSignal) {
	const { root, workflow, actor } = binding;
	const target = await authorizeGitTargetForPrincipal(
		actor,
		{ narratorId: root.id },
		"write",
		signal,
	);
	requireReadyGitTarget(target, "write");
	requireWorkflowDevice(target.workspace.deviceId);
	const repo = await readWorkflowRepository(workflow.repositoryPath, signal);
	if (
		!repo ||
		repo.key !== workflow.repositoryKey ||
		!target.workspace.rootPath ||
		!paths.equals(target.workspace.rootPath, repo.cwd)
	) {
		throw workflowConflict("Workflow repository identity changed", "WORKFLOW_GIT_PATH_CHANGED");
	}
	return repo;
}

export async function readWorkflowBranches(
	rootId: string,
	candidate: NarratorPrincipal,
	signal: AbortSignal,
) {
	requireWorkflowBackend();
	const binding = await loadRoot(rootId, candidate, signal);
	const repo = await authorizeWorkflowRepository(binding, signal);
	return listWorkflowBranches(repo, signal);
}

async function loadWorkflowSource(
	rootId: string,
	sourceId: string,
	actor: NarratorPrincipal,
	signal: AbortSignal,
) {
	const source = await loadNarratorForAccess(sourceId, actor, "write", { signal });
	const member = findMember(rootId, sourceId);
	assertWorkflowMemberTx(db, rootId, sourceId, true);
	if (!source.cwd || !paths.equals(source.cwd, member.path)) throw workflowUnknown();
	return { source, member };
}

async function assertSourceRepository(repo: WorkflowRepository, path: string, signal: AbortSignal) {
	const bound = await readWorkflowRepository(path, signal);
	if (!bound || bound.key !== repo.key || !paths.equals(await realpath(path), path)) {
		throw workflowConflict("Source worktree changed", "WORKFLOW_GIT_PATH_CHANGED");
	}
}

function selectedWorktreeModel(
	source: Narrator,
	input: Pick<WorkflowWorktreeInput, "inheritModel" | "model">,
) {
	const model = input.inheritModel
		? workflowSourceModelOf(source)
		: normalizeAutoModelValueForSave(input.model);
	if (model === FOLLOW_PARENT_MODEL)
		throw new ValidationError("Only subagents can follow a parent model");
	return model;
}
export async function suggestWorkflowWorktreeBranch(
	rootId: string,
	input: WorkflowBranchNamingInput,
	candidate: NarratorPrincipal,
	signal: AbortSignal,
	generate = requestWorkflowBranchCandidate,
	options: { background?: boolean } = {},
): Promise<{ branch: string }> {
	requireWorkflowBackend();
	const binding = await loadRoot(rootId, candidate, signal);
	const { actor, root } = binding;
	const { member, source } = await loadWorkflowSource(root.id, input.sourceId, actor, signal);
	const repo = await authorizeWorkflowRepository(binding, signal);
	await assertSourceRepository(repo, member.path, signal);
	const gitSignal = () => AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
	try {
		const guide = workflowBranchNamingGuide(
			await readWorkflowBranchNamingEvidence(repo, member.path, gitSignal()),
		);
		const branch = await generateWorkflowBranchName(
			(namingSignal) =>
				generate(
					actor,
					input.sourceId,
					input.requirement,
					namingSignal,
					selectedWorktreeModel(source, input) ?? workflowSourceModelOf(source),
					guide,
				),
			guide,
			signal,
			options,
		);
		return { branch: await availableWorkflowBranchName(repo, branch, gitSignal()) };
	} catch (error) {
		signal.throwIfAborted();
		if (
			error instanceof WorktreeBranchNameError ||
			(error instanceof AppError && error.code === "WORKFLOW_WORKTREE_EXISTS")
		)
			throw error;
		throw new WorktreeBranchNameError("generation_failed");
	}
}
async function withWorkflowRepository<T>(
	rootId: string,
	candidate: NarratorPrincipal,
	signal: AbortSignal,
	action: (binding: Root & { repo: WorkflowRepository }) => Promise<T>,
): Promise<T> {
	requireWorkflowBackend();
	return withNarratorMutationAdmission(
		rootId,
		async () => {
			const binding = await loadRoot(rootId, candidate, signal);
			return withWorkspaceRepositoryLock(binding.workflow.repositoryKey, async () => {
				const repo = await authorizeWorkflowRepository(binding, signal);
				return action({ ...binding, repo });
			});
		},
		{ failIfBusy: true },
	);
}

function defaultPosition(index: number) {
	return { x: 320 + ((index - 1) % 3) * 270, y: Math.floor((index - 1) / 3) * 140 };
}

async function createChild(input: {
	root: Narrator;
	checkout: WorkflowCheckout;
	actor: NarratorPrincipal;
	index: number;
	title?: string;
	position?: { x: number; y: number };
	requestId?: string;
	source?: Narrator;
	inheritContext?: WorkflowWorktreeInput["inheritContext"];
	model?: string;
	inheritModel?: boolean;
	inheritPrompt?: boolean;
	duties?: WorkflowWorktreeInput["duties"];
	inheritance?: WorkflowSessionInheritance & { childId: string };
	signal: AbortSignal;
	discovery?: boolean;
}) {
	const { root, checkout, actor, source, signal } = input;
	return narratorService.create(
		{
			...input.inheritance?.settings,
			cwd: checkout.path,
			title: input.title ?? checkout.label,
			contextProjectId: root.contextProjectId,
			ownerUserId: input.discovery ? (root.ownerUserId ?? actor.userId) : actor.userId,
			visibility: "private",
			writeAudience: "owner",
			model: input.model,
			reasoningEffort: input.inheritModel ? source?.reasoningEffort : undefined,
			fastModeOverride: input.inheritModel ? source?.fastModeOverride : undefined,
			systemPrompt: input.inheritPrompt ? (source?.systemPrompt ?? undefined) : undefined,
		},
		{
			signal,
			reservedId: input.inheritance?.childId,
			inTransaction: (tx, row) => {
				const principal = currentCommunicationPrincipalTx(tx, actor.userId);
				assertCommunicationAccessTx(tx, root.id, principal, "write");
				assertWorkflowMemberTx(tx, root.id, root.id, true);
				if (source) {
					assertCommunicationAccessTx(tx, source.id, principal, "write");
					assertWorkflowMemberTx(tx, root.id, source.id, true);
				}
				input.inheritance?.seed?.(tx);
				if (source && input.inheritContext === "full") {
					inheritWorkflowHistory(tx, source, row.id, actor.userId);
				}
				tx.insert(workflowMembers)
					.values({
						rootId: root.id,
						narratorId: row.id,
						path: checkout.path,
						registration: checkout.registration,
						label: checkout.label,
						branch: checkout.branch,
						duties: input.duties,
						...(input.position ?? defaultPosition(input.index)),
					})
					.run();
				if (source && input.inheritContext === "compressed") {
					const latest = tx
						.select({ version: narrators.messageVersion })
						.from(narrators)
						.where(eq(narrators.id, source.id))
						.get();
					if (!latest) throw new NotFoundError("Narrator", source.id);
					enqueueWorkflowSummary(tx, {
						targetId: row.id,
						sourceId: source.id,
						actorId: actor.userId,
						sourceVersion: latest.version,
						targetVersion: row.messageVersion,
						model: workflowSourceModelOf(row),
					});
				}
				advanceWorkflowRevision(tx, root.id);
				if (input.requestId) completeWorkflowOperation(tx, input.requestId, row.id);
			},
		},
	);
}

function markGitUnavailable(rootId: string) {
	const changed = db.transaction((tx) => {
		const updated = tx
			.update(workflows)
			.set({ gitState: "unavailable" })
			.where(and(eq(workflows.rootId, rootId), ne(workflows.gitState, "unavailable")))
			.returning({ id: workflows.rootId })
			.get();
		if (updated) {
			bumpWorkflowEdges(tx, rootId);
			advanceWorkflowRevision(tx, rootId);
		}
		return !!updated;
	});
	if (changed) publishCommunicationChanged(membersOf(rootId).map((member) => member.narratorId));
}

async function releaseWorkflowAttachment(
	rootId: string,
	childId: string,
	repo: WorkflowRepository,
	checkout: WorkflowCheckout,
	signal: AbortSignal,
) {
	const requestId = checkout.attachmentRequestId;
	if (!requestId || !completedWorkflowAdd(rootId, requestId, childId)) return;
	try {
		await unlockWorkflowAttachment(repo, checkout, signal);
	} catch (error) {
		logger.warn("Could not release the completed workflow worktree lock", {
			rootId,
			childId,
			error: String(error),
		});
	}
}

async function reconcileCheckouts(
	root: Narrator,
	repo: WorkflowRepository,
	checkouts: WorkflowCheckout[],
	actor: NarratorPrincipal,
	signal: AbortSignal,
) {
	const rows = membersOf(root.id);
	const registrations = new Set(rows.map((member) => member.registration));
	const byObserved = new Map(checkouts.map((checkout) => [checkout.registration, checkout]));
	const changed = new Set<string>();
	for (const member of rows) {
		if (!member.registration || (member.state !== "active" && member.state !== "missing")) continue;
		const current = byObserved.get(member.registration);
		const available = current && !current.archived;
		const samePath = available && paths.equals(current.path, member.path);
		if (!samePath && member.state === "active") {
			db.transaction((tx) => updateWorkflowMemberState(tx, member, "missing"));
			changed.add(member.narratorId);
		}
		if (!available) continue;
		if (!samePath) {
			const rebound = await withNarratorMutationAdmission(
				member.narratorId,
				async () => {
					const child = await loadNarratorForAccess(member.narratorId, actor, "write", { signal });
					requireIdle(child);
					await rebindWorkflowMember({
						repo,
						member,
						child,
						checkout: current,
						actorId: actor.userId,
						signal,
						authorizeDestination: (path) =>
							authorizeDestination({ root, repo, actor }, path, signal),
					});
					return true;
				},
				{ failIfBusy: true },
			).catch((error: unknown) => {
				if (error instanceof AppError && [403, 404, 409].includes(error.statusCode)) return false;
				throw error;
			});
			if (rebound) changed.add(member.narratorId);
			continue;
		}
		if (current.attachmentRequestId) {
			await releaseWorkflowAttachment(root.id, member.narratorId, repo, current, signal);
		}
		if (
			member.state === "missing" ||
			current.label !== member.label ||
			current.branch !== member.branch
		) {
			db.update(workflowMembers)
				.set({ state: "active", branch: current.branch, label: current.label })
				.where(eq(workflowMembers.narratorId, member.narratorId))
				.run();
			changed.add(member.narratorId);
		}
	}
	let memberCount = rows.length;
	for (const checkout of checkouts) {
		if (
			checkout.archived ||
			checkout.attachmentRequestId ||
			registrations.has(checkout.registration)
		)
			continue;
		if (memberCount >= L.members)
			throw workflowConflict("Workflow member limit reached", "WORKFLOW_LIMIT");
		await authorizeDestination({ root, repo, actor }, checkout.path, signal);
		const child = await createChild({
			root,
			checkout,
			actor,
			index: memberCount++,
			signal,
			discovery: true,
		});
		changed.add(child.id);
	}
	const wasUnavailable = db.transaction((tx) => {
		const update = tx
			.update(workflows)
			.set({ gitState: "ready" })
			.where(and(eq(workflows.rootId, root.id), ne(workflows.gitState, "ready")))
			.returning({ id: workflows.rootId })
			.get();
		if (update || changed.size) advanceWorkflowRevision(tx, root.id);
		return !!update;
	});
	if (wasUnavailable) for (const row of rows) changed.add(row.narratorId);
	publishCommunicationChanged([...changed, ...(changed.size ? [root.id] : [])]);
}

export async function refreshWorkflow(
	rootId: string,
	actor: NarratorPrincipal,
	signal: AbortSignal,
	force = false,
) {
	const initial = readWorkflowGraph(rootId, actor);
	if (!initial.canWrite || (!force && (refreshTimes.get(rootId) ?? 0) > Date.now() - DISCOVERY_TTL))
		return initial;
	try {
		await withWorkflowRepository(rootId, actor, signal, async ({ root, repo, actor }) => {
			try {
				await reconcileCheckouts(
					root,
					repo,
					await listWorkflowCheckouts(repo, signal),
					actor,
					signal,
				);
			} catch (error) {
				if (!signal.aborted) markGitUnavailable(rootId);
				throw error;
			}
		});
		if (refreshTimes.size >= MAX_REFRESH_KEYS) {
			const oldest = refreshTimes.keys().next().value;
			if (oldest !== undefined) refreshTimes.delete(oldest);
		}
		refreshTimes.delete(rootId);
		refreshTimes.set(rootId, Date.now());
	} catch (error) {
		if (signal.aborted || force) throw error;
		logger.warn("Workflow refresh did not complete", { rootId, error: String(error) });
	}
	return readWorkflowGraph(rootId, actor);
}

function requireIdle(row: Narrator) {
	if (row.status === "working" || row.status === "waiting" || getExecutionOwner(row.id)) {
		throw workflowConflict(
			"Wait for the session to finish before modifying its worktree",
			"WORKFLOW_BUSY",
		);
	}
}

async function authorizeDestination(
	binding: Pick<Root, "root" | "actor"> & { repo: WorkflowRepository },
	path: string,
	signal: AbortSignal,
) {
	const target = await authorizeGitDestinationForPrincipal(
		binding.actor,
		binding.root.id,
		path,
		"write",
		signal,
	);
	if (!target.workspace.capabilities.write || target.workspace.repositoryKey !== binding.repo.key)
		throw new NotFoundError("Workflow", binding.root.id);
}

function worktreeDestinationOccupied() {
	return workflowConflict(
		"A directory or worktree already occupies the destination path",
		"WORKFLOW_WORKTREE_EXISTS",
	);
}

export async function addWorkflowWorktree(
	rootId: string,
	input: WorkflowWorktreeInput,
	candidate: NarratorPrincipal,
	signal: AbortSignal,
): Promise<WorkflowWorktreeResult> {
	const createdId = await withWorkflowRepository(rootId, candidate, signal, async (binding) => {
		const { actor, root, repo } = binding;
		const sourceId = input.sourceId ?? root.id;
		const proposal = workflowProposal([rootId, input]);
		const known = getWorkflowOperation(input.requestId, actor.userId, rootId, "add", proposal);
		if (known?.state === "succeeded") {
			if (!known.resultId) throw workflowUnknown();
			return known.resultId;
		}
		if (known?.state === "failed") throw workflowRequestFailed();
		return withNarratorMutationAdmission(
			sourceId,
			async () => {
				const { source, member } = await loadWorkflowSource(root.id, sourceId, actor, signal);
				const model = selectedWorktreeModel(source, input);
				const destination = workflowCheckoutPath(repo, input.branch, input.worktreeName);
				await authorizeDestination(binding, destination, signal);
				const members = membersOf(rootId);
				const checkout = (await listWorkflowCheckouts(repo, signal)).find((item) =>
					paths.equals(item.path, destination),
				);
				const op = claimWorkflowOperation({
					id: input.requestId,
					kind: "add",
					actorId: actor.userId,
					scopeKey: rootId,
					proposal,
				});
				const attachmentRequestId = workflowCheckoutReceipt(input);
				let potentialChange = !op.fresh;
				let checkoutVerified = !op.fresh;
				try {
					if (
						!op.fresh &&
						(!checkout ||
							checkout.archived ||
							checkout.branch !== input.branch ||
							checkout.attachmentRequestId !== attachmentRequestId)
					)
						throw workflowUnknown();
					if (op.fresh && (checkout || (await pathExists(destination)))) {
						throw worktreeDestinationOccupied();
					}
					const adopted =
						checkout && members.find((value) => value.registration === checkout.registration);
					if (adopted) {
						return db.transaction((tx) => {
							const id = adopted.narratorId;
							assertCommunicationAccessTx(
								tx,
								id,
								currentCommunicationPrincipalTx(tx, actor.userId),
								"read",
							);
							if (input.title !== undefined) {
								const existing = tx
									.select({ title: narrators.title })
									.from(narrators)
									.where(eq(narrators.id, id))
									.get();
								if (existing?.title !== input.title) {
									throw workflowConflict(
										"The worktree already has a session with a different title. Rename it from the workflow.",
										"WORKFLOW_WORKTREE_TITLE_NOT_APPLIED",
									);
								}
							}
							if (input.inheritContext && input.inheritContext !== "fresh") throw workflowUnknown();
							if (input.duties?.length || input.inheritConfig?.length) throw workflowUnknown();
							completeWorkflowOperation(tx, input.requestId, id);
							return id;
						});
					}
					if (members.length >= L.members)
						throw workflowConflict("Workflow member limit reached", "WORKFLOW_LIMIT");
					if (input.inheritContext === "full") requireIdle(source);
					await assertSourceRepository(repo, member.path, signal);
					const childId = input.inheritConfig?.length ? generateId() : undefined;
					const inheritance =
						childId && input.inheritConfig
							? {
									...(await prepareWorkflowSessionInheritance(
										source,
										childId,
										input.inheritConfig,
										actor.userId,
										signal,
									)),
									childId,
								}
							: undefined;
					const created =
						checkout ??
						(await addWorkflowCheckout(repo, member.path, input, destination, signal, async () => {
							if (await pathExists(destination)) throw worktreeDestinationOccupied();
							await revalidateLifecycleTarget(destination);
							potentialChange = true;
						}));
					checkoutVerified = true;
					const child = await createChild({
						root,
						checkout: created,
						actor,
						index: members.length,
						title: input.title,
						position: input.position,
						requestId: input.requestId,
						source,
						inheritContext: input.inheritContext,
						model,
						inheritModel: input.inheritModel,
						inheritPrompt: input.inheritPrompt,
						inheritance,
						duties: input.duties,
						signal,
					});
					await releaseWorkflowAttachment(rootId, child.id, repo, created, signal);
					return child.id;
				} catch (error) {
					failWorkflowOperation(input.requestId, potentialChange ? "unknown" : "failed");
					if (
						potentialChange &&
						((attachmentRequestId && (!checkoutVerified || input.inheritConfig !== undefined)) ||
							(error instanceof AppError && error.code === "WORKFLOW_REQUEST_FAILED"))
					)
						throw workflowUnknown();
					throw error;
				}
			},
			{ failIfBusy: true },
		);
	});
	if (input.inheritContext === "compressed") wakeWorkflowSummaryQueue();
	const graph = readWorkflowGraph(rootId, candidate);
	if (
		!graph.nodes.some((node) => node.id === createdId) &&
		!graph.archived.some((node) => node.id === createdId)
	) {
		assertCommunicationAccessTx(
			db,
			createdId,
			currentCommunicationPrincipalTx(db, candidate.userId),
			"read",
		);
	}
	return { ...graph, createdId };
}

export async function changeWorkflowWorktree(
	rootId: string,
	childId: string,
	kind: "archive" | "remove",
	requestId: string,
	candidate: NarratorPrincipal,
	signal: AbortSignal,
) {
	if (rootId === childId) throw new ValidationError("The workflow root is not a child worktree");
	await withWorkflowRepository(rootId, candidate, signal, async (binding) => {
		const actor = binding.actor;
		const proposal = workflowProposal([rootId, childId, kind]);
		const known = getWorkflowOperation(requestId, actor.userId, rootId, kind, proposal);
		if (known?.state === "succeeded") return;
		const memberExists = () =>
			db
				.select({ id: workflowMembers.narratorId })
				.from(workflowMembers)
				.where(and(eq(workflowMembers.rootId, rootId), eq(workflowMembers.narratorId, childId)))
				.get();
		if (kind === "remove" && known && known.state !== "failed" && !memberExists()) {
			db.transaction((tx) => {
				completeWorkflowOperation(tx, requestId, childId);
				advanceWorkflowRevision(tx, rootId);
			});
			return;
		}
		await withNarratorMutationAdmission(
			childId,
			async () => {
				const op = claimWorkflowOperation({
					id: requestId,
					actorId: actor.userId,
					scopeKey: rootId,
					kind,
					resultId: childId,
					proposal,
				});
				if (!op.fresh && op.row.state === "failed") throw workflowRequestFailed();
				try {
					const member = findMember(rootId, childId);
					const child = await loadNarratorForAccess(childId, actor, "write", { signal });
					requireIdle(child);
					const change = {
						repo: binding.repo,
						member,
						child,
						requestId,
						fresh: op.fresh,
						signal,
						actorId: actor.userId,
						checkouts: await listWorkflowCheckouts(binding.repo, signal),
						authorizeDestination: (path: string) => authorizeDestination(binding, path, signal),
					};
					if (kind === "archive") {
						await archiveWorkflowMember(
							change,
							join(binding.repo.cwd, WORKFLOW_WORKTREE_DIR, WORKFLOW_ARCHIVE_DIR, child.id),
						);
					} else await removeWorkflowMember(change);
					publishCommunicationChanged([rootId, childId]);
				} catch (error) {
					const row = db
						.select()
						.from(workflowMembers)
						.where(eq(workflowMembers.narratorId, childId))
						.get();
					const uncertain = row?.state === "moving" || row?.state === "removing";
					const definite = workflowChangeDefinitelyDidNotRun(error);
					if (uncertain && definite && row) {
						db.transaction((tx) =>
							updateWorkflowMemberState(tx, row, kind === "archive" ? "active" : "archived"),
						);
						publishCommunicationChanged([rootId, childId]);
					}
					failWorkflowOperation(requestId, uncertain && !definite ? "unknown" : "failed");
					throw error;
				}
			},
			{ failIfBusy: true },
		);
	});
	return readWorkflowGraph(rootId, candidate);
}
