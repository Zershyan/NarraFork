import { AsyncResource } from "node:async_hooks";
import type { WorkflowBranchNamingInput, WorkflowWorktreeTaskFailure } from "@shared/workflow";
import { activeDatabaseBackend } from "../db";
import { AppError } from "../lib/errors";
import { hotSafe } from "../lib/hot-safe";
import { generateId } from "../lib/id";
import { logger } from "../lib/logger";
import { trackCommunicationWork } from "./agent-runtime/async-work";
import type { NarratorPrincipal } from "./narrator-acl";
import { addWorkflowWorktree, suggestWorkflowWorktreeBranch } from "./workflow-service";
import {
	claimWorkflowWorktreeTask,
	failWorkflowWorktreeNaming,
	freezeWorkflowWorktreeBranch,
	settleWorkflowWorktreeCreation,
	type WorkflowWorktreeTaskRow,
	workflowWorktreeCreationInput,
} from "./workflow-worktree-tasks";
import { WorktreeBranchNameError } from "./worktree-branch-naming";

type Ports = {
	suggest: (
		rootId: string,
		input: WorkflowBranchNamingInput,
		actor: NarratorPrincipal,
		signal: AbortSignal,
	) => Promise<{ branch: string }>;
	create: typeof addWorkflowWorktree;
};
type Queue = {
	context: AsyncResource;
	shutdown: AbortController;
	resumePending: boolean;
	ports: Ports;
	timer?: ReturnType<typeof setTimeout>;
	busy: boolean;
	requested: boolean;
};
const runtime = hotSafe("narrafork.workflow-worktree-task-queue", () => ({
	epoch: generateId(),
	queue: null as Queue | null,
}));
const namingStageTimeoutMs = 75_000;
const creationTimeoutMs = 120_000;

function creationFailure(error: unknown, timedOut: boolean): WorkflowWorktreeTaskFailure {
	if (timedOut) return "creation_timeout";
	if (error instanceof AppError) {
		switch (error.code) {
			case "WORKFLOW_WORKTREE_EXISTS":
			case "WORKFLOW_BUSY":
			case "WORKFLOW_LIMIT":
			case "WORKFLOW_INVALID_BASE_BRANCH":
			case "WORKFLOW_INHERIT_LIMIT":
			case "WORKFLOW_SOURCE_CONFIG_CHANGED":
				return error.code;
		}
		if (
			error.statusCode === 403 ||
			error.statusCode === 404 ||
			error.code === "WORKFLOW_MEMBER_INACTIVE" ||
			error.code === "WORKFLOW_GIT_PATH_CHANGED"
		)
			return "source_unavailable";
	}
	return "creation_failed";
}

async function createFromWorktreeTask(queue: Queue, job: WorkflowWorktreeTaskRow) {
	const input = workflowWorktreeCreationInput(job);
	if (!input) {
		settleWorkflowWorktreeCreation(job);
		return;
	}
	const actor = { userId: job.actorId, isAdmin: false };
	const deadline = AbortSignal.timeout(creationTimeoutMs);
	const signal = AbortSignal.any([queue.shutdown.signal, deadline]);
	let failure: WorkflowWorktreeTaskFailure | undefined;
	try {
		signal.throwIfAborted();
		await queue.ports.create(job.rootId, input, actor, signal);
	} catch (error) {
		failure = creationFailure(error, deadline.aborted);
	}
	if (!queue.shutdown.signal.aborted) settleWorkflowWorktreeCreation(job, failure);
}

async function runWorktreeTask(queue: Queue, job: WorkflowWorktreeTaskRow) {
	if (job.status === "creating") return createFromWorktreeTask(queue, job);
	const deadline = AbortSignal.timeout(namingStageTimeoutMs);
	const signal = AbortSignal.any([queue.shutdown.signal, deadline]);
	let branch: string;
	try {
		if (!job.requirement) throw new WorktreeBranchNameError("invalid");
		signal.throwIfAborted();
		({ branch } = await queue.ports.suggest(
			job.rootId,
			{
				sourceId: job.sourceId,
				requirement: job.requirement,
				model: job.options?.model,
				inheritModel: job.options?.inheritModel,
			},
			{ userId: job.actorId, isAdmin: false },
			signal,
		));
		signal.throwIfAborted();
	} catch (error) {
		if (queue.shutdown.signal.aborted) return;
		const failure = deadline.aborted
			? "naming_timeout"
			: error instanceof WorktreeBranchNameError
				? (`naming_${error.reason}` as const)
				: error instanceof AppError && error.code === "WORKFLOW_WORKTREE_EXISTS"
					? error.code
					: "source_unavailable";
		failWorkflowWorktreeNaming(job, failure);
		return;
	}
	const frozen = freezeWorkflowWorktreeBranch(job, branch);
	if (frozen) await createFromWorktreeTask(queue, frozen);
}

async function runQueueStep(queue: Queue) {
	if (queue.shutdown.signal.aborted) return false;
	const job = claimWorkflowWorktreeTask(runtime.epoch, queue.resumePending);
	if (!job) return false;
	if (job !== true) await runWorktreeTask(queue, job);
	return true;
}

function schedule(queue: Queue, delay = 0) {
	if (queue.shutdown.signal.aborted || queue.timer || queue.busy) return;
	queue.timer = setTimeout(() => {
		queue.timer = undefined;
		queue.busy = true;
		queue.requested = false;
		queue.context.runInAsyncScope(() => {
			const step = runQueueStep(queue)
				.then((more) => (more ? 0 : null))
				.catch(() => {
					logger.warn("工作树创建队列暂不可用");
					return 1_000;
				});
			void trackCommunicationWork(step).then((next) => {
				queue.busy = false;
				if (next !== null || queue.requested) schedule(queue, next ?? 0);
			});
		});
	}, delay);
	queue.timer.unref();
}

export const workflowWorktreeQueueEpoch = () => runtime.epoch;

export function wakeWorkflowWorktreeQueue() {
	const queue = runtime.queue;
	if (!queue) return;
	queue.requested = true;
	schedule(queue);
}

export function startWorkflowWorktreeQueue(resumePending: boolean, ports: Partial<Ports> = {}) {
	if (activeDatabaseBackend !== "sqlite" || runtime.queue) return;
	runtime.queue = {
		context: new AsyncResource("workflowWorktreeTask"),
		shutdown: new AbortController(),
		resumePending,
		ports: {
			suggest: (rootId, input, actor, signal) =>
				suggestWorkflowWorktreeBranch(rootId, input, actor, signal, undefined, {
					background: true,
				}),
			create: addWorkflowWorktree,
			...ports,
		},
		busy: false,
		requested: false,
	};
	wakeWorkflowWorktreeQueue();
}

export function stopWorkflowWorktreeQueue() {
	const queue = runtime.queue;
	if (!queue) return;
	queue.shutdown.abort();
	clearTimeout(queue.timer);
	queue.context.emitDestroy();
	runtime.queue = null;
}
