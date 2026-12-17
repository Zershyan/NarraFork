import { AsyncResource } from "node:async_hooks";
import type { WorkflowSummaryState } from "@shared/workflow";
import { and, asc, eq, isNotNull, sql } from "drizzle-orm";
import { activeDatabaseBackend, db } from "../db";
import {
	workflowContextSummaries as jobs,
	narratorMessageRefs,
	narrators,
	workflowMembers,
} from "../db/schema";
import { summaryGenerate } from "../lib/agent";
import { AppError, NotFoundError } from "../lib/errors";
import { hotSafe } from "../lib/hot-safe";
import { generateId } from "../lib/id";
import { logger } from "../lib/logger";
import { getUserLanguage } from "../lib/prompt-i18n";
import { resolveEffectiveModel } from "../lib/settings/provider";
import { broadcastToNarrator } from "../websocket/narrator-ws";
import { trackCommunicationWork } from "./agent-runtime/async-work";
import { getExecutionOwner } from "./agent-runtime/ownership";
import type { NarratorPrincipal } from "./narrator-acl";
import {
	assertCommunicationAccessTx,
	currentCommunicationPrincipalTx,
} from "./narrator-communication/access";
import { dbTransactionWithSeqFloor } from "./narrator-refs/seq-floor-tx";
import type { NarratorCreationTransaction as Tx } from "./narrator-service";
import { withNarratorMutationAdmission } from "./narrator-session-state";
import { assertWorkflowMemberTx, requireWorkflowBackend } from "./workflow-graph";
import { attachWorkflowSummary } from "./workflow-history";

type Job = typeof jobs.$inferSelect;
type Failure = NonNullable<Job["failure"]>;
type JobSeed = Pick<
	Job,
	"targetId" | "sourceId" | "actorId" | "sourceVersion" | "targetVersion" | "model"
>;
type Reader = Pick<Tx, "all" | "select">;

const SUMMARY_TIMEOUT_MS = 120_000;
const SUMMARY_INPUT_CHARS = 32_000;
const SUMMARY_OUTPUT_TOKENS = 4_096;
const unfinished = ["pending", "running", "failed"] as const;

type Queue = {
	context: AsyncResource;
	shutdown: AbortController;
	resumePending: boolean;
	timer?: ReturnType<typeof setTimeout>;
	busy: boolean;
	requested: boolean;
	active?: { id: string; cancel: AbortController };
};
const runtime = hotSafe("narrafork.workflow-context-summary", () => ({
	epoch: generateId(),
	queue: null as Queue | null,
}));

class SummaryRejected extends Error {
	constructor(readonly reason: Failure) {
		super(reason);
	}
}

function queuePosition() {
	return { queueEpoch: runtime.epoch, queuedAt: new Date().toISOString() };
}

export function enqueueWorkflowSummary(tx: Tx, seed: JobSeed): void {
	tx.insert(jobs)
		.values({ ...seed, ...queuePosition() })
		.run();
}

function readJob(tx: Reader, targetId: string) {
	return tx.select().from(jobs).where(eq(jobs.targetId, targetId)).get();
}

function memberRoot(tx: Reader, targetId: string): string {
	const member = tx
		.select({ rootId: workflowMembers.rootId })
		.from(workflowMembers)
		.where(eq(workflowMembers.narratorId, targetId))
		.get();
	if (!member) throw new SummaryRejected("unavailable");
	return member.rootId;
}

function messageVersion(tx: Reader, id: string) {
	return tx
		.select({ version: narrators.messageVersion })
		.from(narrators)
		.where(eq(narrators.id, id))
		.get()?.version;
}

function observeInputs(tx: Reader, rootId: string, job: Job): { id: string; version: number } {
	const id = job.sourceId;
	if (!id) throw new SummaryRejected("unavailable");
	try {
		const actor = currentCommunicationPrincipalTx(tx, job.actorId);
		for (const memberId of new Set([rootId, id, job.targetId])) {
			assertCommunicationAccessTx(tx, memberId, actor, "write");
			assertWorkflowMemberTx(tx, rootId, memberId, true);
		}
	} catch (error) {
		if (error instanceof AppError) throw new SummaryRejected("unavailable");
		throw error;
	}
	if (
		messageVersion(tx, job.targetId) !== job.targetVersion ||
		getExecutionOwner(job.targetId) ||
		tx
			.select({ id: narratorMessageRefs.id })
			.from(narratorMessageRefs)
			.where(eq(narratorMessageRefs.narratorId, job.targetId))
			.get() ||
		tx
			.select({ id: narrators.id })
			.from(narrators)
			.where(and(eq(narrators.id, job.targetId), isNotNull(narrators.contextSummary)))
			.get()
	)
		throw new SummaryRejected("target_changed");
	const version = messageVersion(tx, id);
	if (version == null) throw new SummaryRejected("unavailable");
	return { id, version };
}

function sameAttempt(job: Job) {
	return and(
		eq(jobs.targetId, job.targetId),
		eq(jobs.status, "running"),
		eq(jobs.attempt, job.attempt),
		eq(jobs.queueEpoch, job.queueEpoch),
	);
}

function requireCurrentInputs(tx: Reader, rootId: string, job: Job, signal: AbortSignal) {
	signal.throwIfAborted();
	const current = readJob(tx, job.targetId);
	if (
		current?.status !== "running" ||
		current.attempt !== job.attempt ||
		current.queueEpoch !== job.queueEpoch
	)
		throw new SummaryRejected("unavailable");
	const source = observeInputs(tx, rootId, current);
	if (source.version !== job.sourceVersion) throw new SummaryRejected("source_changed");
	return source.id;
}

function summaryView(tx: Reader, rootId: string, job: Job, userId: string): WorkflowSummaryState {
	let canRetry = false;
	let canSkip = false;
	if (job.actorId === userId && unfinished.some((status) => status === job.status)) {
		try {
			const actor = currentCommunicationPrincipalTx(tx, userId);
			assertCommunicationAccessTx(tx, job.targetId, actor, "write");
			assertWorkflowMemberTx(tx, rootId, job.targetId, true);
			canSkip = true;
			if (job.status === "failed" && job.failure !== "target_changed") {
				observeInputs(tx, rootId, job);
				canRetry = true;
			}
		} catch (error) {
			if (!(error instanceof AppError || error instanceof SummaryRejected)) throw error;
		}
	}
	return { status: job.status, failure: job.failure, canRetry, canSkip };
}

function scopedJob(
	tx: Reader,
	rootId: string,
	targetId: string,
	userId: string,
	need: "read" | "write",
) {
	const actor = currentCommunicationPrincipalTx(tx, userId);
	assertCommunicationAccessTx(tx, rootId, actor, "read");
	assertCommunicationAccessTx(tx, targetId, actor, need);
	assertWorkflowMemberTx(tx, rootId, targetId, need === "write");
	return readJob(tx, targetId);
}

export function readWorkflowSummary(rootId: string, targetId: string, actor: NarratorPrincipal) {
	requireWorkflowBackend();
	const job = scopedJob(db, rootId, targetId, actor.userId, "read");
	return job ? summaryView(db, rootId, job, actor.userId) : null;
}

export function changeWorkflowSummary(
	rootId: string,
	targetId: string,
	actor: NarratorPrincipal,
	action: "retry" | "skip",
) {
	requireWorkflowBackend();
	const state = db.transaction((tx) => {
		const job = scopedJob(tx, rootId, targetId, actor.userId, "write");
		if (!job || job.actorId !== actor.userId) throw new NotFoundError("Workflow summary", targetId);
		if (action === "skip" && unfinished.some((status) => status === job.status)) {
			tx.update(jobs)
				.set({ status: "skipped", failure: null })
				.where(eq(jobs.targetId, targetId))
				.run();
		} else if (action === "retry" && job.status === "failed" && job.failure !== "target_changed") {
			try {
				const { version } = observeInputs(tx, rootId, job);
				tx.update(jobs)
					.set({ status: "pending", failure: null, sourceVersion: version, ...queuePosition() })
					.where(eq(jobs.targetId, targetId))
					.run();
			} catch (error) {
				if (!(error instanceof SummaryRejected)) throw error;
				tx.update(jobs).set({ failure: error.reason }).where(eq(jobs.targetId, targetId)).run();
			}
		}
		return summaryView(tx, rootId, readJob(tx, targetId) ?? job, actor.userId);
	});
	const active = runtime.queue?.active;
	if (state.status === "skipped" && active?.id === targetId) active.cancel.abort();
	if (state.status === "pending") wakeWorkflowSummaryQueue();
	return state;
}

async function abortable<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
	signal.throwIfAborted();
	const interrupted = Promise.withResolvers<never>();
	const abort = () => interrupted.reject(signal.reason);
	signal.addEventListener("abort", abort, { once: true });
	try {
		return await Promise.race([interrupted.promise, work()]);
	} finally {
		signal.removeEventListener("abort", abort);
	}
}

async function generateSummary(rootId: string, job: Job, signal: AbortSignal): Promise<string> {
	const sourceId = requireCurrentInputs(db, rootId, job, signal);
	const { narratorContext } = await import("./narrator-context");
	const locale = await getUserLanguage(job.actorId);
	requireCurrentInputs(db, rootId, job, signal);
	const prepared = await narratorContext.prepareContextSummary(sourceId, locale, {
		signal,
		maxChars: SUMMARY_INPUT_CHARS,
	});
	requireCurrentInputs(db, rootId, job, signal);
	if (!prepared)
		return locale === "zh-CN" ? "没有可继承的会话记录。" : "No conversation history to inherit.";
	const result = await summaryGenerate(
		prepared.userText,
		prepared.systemPrompt,
		{ narratorId: job.targetId, userId: job.actorId, kind: "fork_summary" },
		signal,
		undefined,
		resolveEffectiveModel(job.model),
		SUMMARY_OUTPUT_TOKENS,
		false,
		undefined,
		undefined,
		undefined,
		{ maxRetries: 0 },
	);
	const text = result.text.trim();
	if (!text || text.length > SUMMARY_INPUT_CHARS || result.outputTruncated)
		throw new SummaryRejected("generation_failed");
	return text;
}

async function processJob(queue: Queue, job: Job): Promise<void> {
	const cancel = new AbortController();
	queue.active = { id: job.targetId, cancel };
	const deadline = AbortSignal.timeout(SUMMARY_TIMEOUT_MS);
	const signal = AbortSignal.any([queue.shutdown.signal, cancel.signal, deadline]);
	try {
		const rootId = memberRoot(db, job.targetId);
		const summary = await abortable(signal, () => generateSummary(rootId, job, signal));
		const version = await withNarratorMutationAdmission(
			job.targetId,
			async () =>
				dbTransactionWithSeqFloor(job.targetId, (tx) => {
					requireCurrentInputs(tx, rootId, job, signal);
					const version = attachWorkflowSummary(tx, job.targetId, summary);
					tx.update(jobs).set({ status: "succeeded", failure: null }).where(sameAttempt(job)).run();
					return version;
				}),
			{ failIfBusy: true },
		);
		broadcastToNarrator(job.targetId, {
			type: "compact_done",
			narratorId: job.targetId,
			messageVersion: version,
		});
	} catch (error) {
		if (queue.shutdown.signal.aborted || cancel.signal.aborted) return;
		const failure =
			deadline.aborted || (error instanceof Error && error.name === "TimeoutError")
				? "timeout"
				: error instanceof SummaryRejected
					? error.reason
					: "generation_failed";
		db.update(jobs).set({ status: "failed", failure }).where(sameAttempt(job)).run();
	} finally {
		queue.active = undefined;
	}
}

async function runQueueStep(queue: Queue): Promise<boolean> {
	const next = db.transaction((tx) => {
		// 单并发且当前没有活跃请求：遗留 running 的模型调用不重发。
		const orphan = tx.select().from(jobs).where(eq(jobs.status, "running")).get();
		const pending =
			orphan ??
			tx
				.select()
				.from(jobs)
				.where(eq(jobs.status, "pending"))
				.orderBy(asc(jobs.queuedAt), asc(jobs.targetId))
				.get();
		if (!pending) return null;
		if (orphan || (!queue.resumePending && pending.queueEpoch !== runtime.epoch)) {
			tx.update(jobs)
				.set({ status: "failed", failure: "interrupted" })
				.where(eq(jobs.targetId, pending.targetId))
				.run();
			return true;
		}
		return tx
			.update(jobs)
			.set({ status: "running", queueEpoch: runtime.epoch, attempt: sql`${jobs.attempt} + 1` })
			.where(and(eq(jobs.targetId, pending.targetId), eq(jobs.status, "pending")))
			.returning()
			.get();
	});
	if (!next) return false;
	if (next !== true) await processJob(queue, next);
	return true;
}

function schedule(queue: Queue, delay = 0): void {
	if (queue.shutdown.signal.aborted || queue.timer || queue.busy) return;
	queue.timer = setTimeout(() => {
		queue.timer = undefined;
		queue.busy = true;
		queue.requested = false;
		queue.context.runInAsyncScope(() => {
			const pass = runQueueStep(queue)
				.then((again) => (again ? 0 : null))
				.catch(() => {
					logger.warn("工作流摘要队列暂不可用");
					return 1_000;
				});
			void trackCommunicationWork(pass).then((delay) => {
				queue.busy = false;
				if (delay !== null || queue.requested) schedule(queue, delay ?? 0);
			});
		});
	}, delay);
	queue.timer.unref();
}

export function wakeWorkflowSummaryQueue(): void {
	const queue = runtime.queue;
	if (!queue) return;
	queue.requested = true;
	schedule(queue);
}

export function startWorkflowSummaryQueue(resumePending: boolean): void {
	if (activeDatabaseBackend !== "sqlite" || runtime.queue) return;
	runtime.queue = {
		context: new AsyncResource("workflowContextSummary"),
		shutdown: new AbortController(),
		resumePending,
		busy: false,
		requested: false,
	};
	wakeWorkflowSummaryQueue();
}

export function stopWorkflowSummaryQueue(): void {
	const queue = runtime.queue;
	if (!queue) return;
	queue.shutdown.abort();
	clearTimeout(queue.timer);
	queue.context.emitDestroy();
	runtime.queue = null;
}
