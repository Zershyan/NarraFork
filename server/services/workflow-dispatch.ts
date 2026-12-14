import { AsyncResource } from "node:async_hooks";
import { WORKFLOW_LIMITS } from "@shared/workflow";
import { and, asc, eq, gt, inArray, or, sql } from "drizzle-orm";
import { activeDatabaseBackend, db } from "../db";
import {
	narratorBufferedMessages,
	workflowChecks,
	workflowDeliveries,
	workflowMembers,
} from "../db/schema";
import { hotSafe } from "../lib/hot-safe";
import { logger } from "../lib/logger";
import type { Locale } from "../lib/prompt-i18n";
import { trackCommunicationWork } from "./agent-runtime/async-work";
import { runAtomicWrite } from "./agent-runtime/runtime-write";
import { enqueueWorkflowDelivery, wakeWorkflowRecipient } from "./workflow-dispatch-inbox";
import {
	classifyWorkflowTypes,
	requestWorkflowDecision,
	selectWorkflowMessages,
	WorkflowDecisionError,
	type WorkflowDecisionMessage,
	type WorkflowDecisionModel,
} from "./workflow-dispatch-model";
import {
	type CompletedWorkflowTurn,
	type DispatchCheck,
	eligibleWorkflowRoutes,
	readWorkflowRoutePrompts,
	recordWorkflowCheck,
	WorkflowDeliveryRevoked,
	type WorkflowEventInput,
	type WorkflowGitPush,
	type WorkflowRoute,
} from "./workflow-dispatch-store";

const CHECK_TIMEOUT_MS = 25_000;
const CONTINUATION_TIMEOUT_MS = 12_000;
const WAKE_PAGE_SIZE = 64;
const runtime = hotSafe("narrafork.workflow-dispatch", () => ({
	context: null as AsyncResource | null,
	controller: null as AbortController | null,
	timer: null as ReturnType<typeof setTimeout> | null,
	running: false,
	requested: false,
	waiters: new Map<string, () => void>(),
}));

export function hasWorkflowDispatchSource(narratorId: string): boolean {
	if (activeDatabaseBackend !== "sqlite") return false;
	try {
		return !!db
			.select({ id: workflowMembers.narratorId })
			.from(workflowMembers)
			.where(and(eq(workflowMembers.narratorId, narratorId), eq(workflowMembers.state, "active")))
			.get();
	} catch {
		return false;
	}
}

/** 辅助检查失败只影响工作流，不影响已经完成的真实会话回复。 */
export function recordCompletedWorkflowTurn(turn: CompletedWorkflowTurn): void {
	recordEvent(turn);
}

export function recordWorkflowGitPush(push: WorkflowGitPush): void {
	recordEvent(push);
}

function recordEvent(event: WorkflowEventInput): string | undefined {
	if (activeDatabaseBackend !== "sqlite" || !event.actorId || !event.output.trim()) return;
	try {
		const id = recordWorkflowCheck(event);
		if (id) scheduleDispatch();
		return id;
	} catch {
		logger.warn("无法记录工作流投递检查", { narratorId: event.narratorId, kind: event.kind });
		return undefined;
	}
}

export async function sendBeforeWorkflowContinuation(
	turn: CompletedWorkflowTurn,
	signal: AbortSignal,
) {
	if (signal.aborted) return;
	const expiresAt = Date.now() + CONTINUATION_TIMEOUT_MS;
	const id = recordEvent({ ...turn, kind: "beforeContinuation", expiresAt });
	if (!id) return;
	const done = Promise.withResolvers<void>();
	const cancel = () => {
		try {
			finish(
				id,
				signal.aborted ? "skipped" : "failed",
				signal.aborted ? "route_revoked" : "model_timeout",
			);
		} catch {
			logger.warn("工作流续跑投递检查未能记录终止状态", { checkId: id });
		} finally {
			done.resolve();
		}
	};
	runtime.waiters.set(id, done.resolve);
	const timer = setTimeout(cancel, Math.max(0, expiresAt - Date.now()));
	signal.addEventListener("abort", cancel, { once: true });
	try {
		if (signal.aborted) cancel();
		await done.promise;
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", cancel);
		runtime.waiters.delete(id);
	}
}

function finish(
	checkId: string,
	status: DispatchCheck["status"],
	error: string | null,
	sent = 0,
): void {
	db.update(workflowChecks)
		.set({
			status,
			error,
			sent,
			input: "",
			output: "",
			event: sql`json_remove(${workflowChecks.event}, '$.humanInput')`,
		})
		.where(
			and(eq(workflowChecks.id, checkId), inArray(workflowChecks.status, ["pending", "running"])),
		)
		.run();
	runtime.waiters.get(checkId)?.();
}

function readDeliveries(checkId: string) {
	return db
		.select({ edgeId: workflowDeliveries.edgeId, state: workflowDeliveries.state })
		.from(workflowDeliveries)
		.where(eq(workflowDeliveries.checkId, checkId))
		.limit(WORKFLOW_LIMITS.hops)
		.all();
}

function saveDecisions(
	check: DispatchCheck,
	routes: readonly WorkflowRoute[],
	messages: readonly WorkflowDecisionMessage[],
): void {
	if (!check.chainJson || !messages.length) return;
	const chainId = check.chainJson.id;
	const edges = new Map(routes.map((edge) => [edge.id, edge]));
	const values = messages.map(({ edgeId, text }) => {
		const edge = edges.get(edgeId);
		if (!edge) throw new WorkflowDecisionError("invalid_model_output");
		return {
			checkId: check.id,
			edgeId,
			edgeRevision: edge.revision,
			recipientId: edge.toId,
			chainId,
			text,
		};
	});
	// 整批决策一次提交。链分叉也共享跳数和方向预算，重启不重新请求模型。
	runAtomicWrite(db, "workflow.saveDecisions", (tx) => {
		const active = tx
			.select({ status: workflowChecks.status })
			.from(workflowChecks)
			.where(eq(workflowChecks.id, check.id))
			.get();
		if (active?.status !== "running" || continuationExpired(check)) return;
		const used = tx
			.select({ id: workflowDeliveries.edgeId })
			.from(workflowDeliveries)
			.where(eq(workflowDeliveries.chainId, chainId))
			.limit(WORKFLOW_LIMITS.hops)
			.all();
		const visited = new Set([...(check.chainJson?.edgeIds ?? []), ...used.map((edge) => edge.id)]);
		const next = values
			.filter((value) => !visited.has(value.edgeId))
			.slice(0, Math.max(0, WORKFLOW_LIMITS.hops - visited.size));
		if (next.length) tx.insert(workflowDeliveries).values(next).onConflictDoNothing().run();
	});
}

function continuationExpired(check: DispatchCheck): boolean {
	return (
		check.event?.kind === "beforeContinuation" &&
		(!runtime.waiters.has(check.id) || (check.event.expiresAt ?? 0) <= Date.now())
	);
}
export interface WorkflowDispatchOptions {
	model?: WorkflowDecisionModel;
	signal?: AbortSignal;
	timeoutMs?: number;
	wake?: (narratorId: string, locale: Locale) => void;
}

/** 生产端串行执行；每次读取一项，避免大事务和无限并发模型调用。 */
export async function runWorkflowDispatchOnce(
	options: WorkflowDispatchOptions = {},
): Promise<boolean> {
	if (activeDatabaseBackend !== "sqlite" || options.signal?.aborted) return false;
	const check = runAtomicWrite(db, "workflow.takeCheck", (tx) => {
		const next = tx
			.select()
			.from(workflowChecks)
			.where(inArray(workflowChecks.status, ["running", "pending"]))
			.orderBy(asc(workflowChecks.createdAt), asc(workflowChecks.id))
			.limit(1)
			.get();
		if (next?.status === "pending")
			tx.update(workflowChecks)
				.set({ status: "running" })
				.where(eq(workflowChecks.id, next.id))
				.run();
		return next;
	});
	if (!check) return false;
	if (continuationExpired(check)) {
		finish(check.id, "failed", "model_timeout");
		return true;
	}
	let deliveries = readDeliveries(check.id);
	if (!deliveries.length) {
		try {
			const routes = eligibleWorkflowRoutes(check);
			if (!routes.length) {
				finish(check.id, "skipped", null);
				return true;
			}
			const model = options.model ?? requestWorkflowDecision;
			const timeout = AbortSignal.timeout(
				Math.min(
					options.timeoutMs ?? CHECK_TIMEOUT_MS,
					check.event?.expiresAt == null
						? CHECK_TIMEOUT_MS
						: Math.max(0, check.event.expiresAt - Date.now()),
				),
			);
			const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
			const context = { ...check, signal };
			const types = [
				...new Map(
					routes.flatMap((edge) =>
						edge.typeId && edge.type
							? [[edge.typeId, { id: edge.typeId, name: edge.type }] as const]
							: [],
					),
				).values(),
			];
			const selected = new Set(await classifyWorkflowTypes(model, context, types));
			const candidates = routes.filter((edge) => edge.typeId === null || selected.has(edge.typeId));
			const rules = readWorkflowRoutePrompts(check, candidates);
			const byId = new Map(candidates.map((edge) => [edge.id, edge]));
			const messages = await selectWorkflowMessages(model, context, rules, (batch) =>
				readWorkflowRoutePrompts(
					check,
					batch.flatMap((edge) => byId.get(edge.id) ?? []),
				),
			);
			signal.throwIfAborted();
			saveDecisions(check, candidates, messages);
			deliveries = readDeliveries(check.id);
		} catch (error) {
			if (options.signal?.aborted) return false;
			if (error instanceof WorkflowDeliveryRevoked) finish(check.id, "skipped", "route_revoked");
			else if (error instanceof WorkflowDecisionError) finish(check.id, "failed", error.reason);
			else if (error instanceof DOMException && error.name === "TimeoutError")
				finish(check.id, "failed", "model_timeout");
			else throw error;
			return true;
		}
	}
	for (const { edgeId, state } of deliveries) {
		if (options.signal?.aborted) return false;
		if (continuationExpired(check)) break;
		if (state !== "pending") continue;
		const recipient = enqueueWorkflowDelivery(check.id, edgeId);
		if (recipient) (options.wake ?? wakeWorkflowRecipient)(recipient, check.locale as Locale);
	}
	const dispositions = readDeliveries(check.id);
	const sent = dispositions.filter(
		(delivery) => delivery.state === "queued" || delivery.state === "delivered",
	).length;
	const failed = dispositions.some((delivery) => delivery.state === "failed");
	const cancelled = dispositions.some((delivery) => delivery.state === "cancelled");
	finish(
		check.id,
		sent ? "sent" : failed ? "failed" : "skipped",
		failed ? "mailbox_full" : cancelled ? "route_revoked" : null,
		sent,
	);
	return true;
}

function scheduleDispatch(delay = 0): void {
	if (!runtime.context || !runtime.controller || runtime.controller.signal.aborted) return;
	runtime.requested = true;
	if (runtime.timer || runtime.running) return;
	runtime.context.runInAsyncScope(() => {
		runtime.timer = setTimeout(() => {
			runtime.timer = null;
			const signal = runtime.controller?.signal;
			if (!signal || signal.aborted) return;
			runtime.running = true;
			runtime.requested = false;
			let retryDelay = 0;
			const pass = runWorkflowDispatchOnce({ signal })
				.then((advanced) => {
					runtime.requested ||= advanced;
				})
				.catch(() => {
					logger.warn("工作流检查后台处理暂缓");
					runtime.requested = true;
					retryDelay = 2000;
				});
			void trackCommunicationWork(pass).finally(() => {
				runtime.running = false;
				if (runtime.requested) scheduleDispatch(retryDelay);
			});
		}, delay);
		runtime.timer.unref();
	});
}

export async function wakeQueuedWorkflowRecipientsOnStartup(
	signal: AbortSignal,
	wake: (narratorId: string) => Promise<unknown> = async (narratorId) => {
		const { wakeInboxIfEligible } = await import("./agent-runtime/inbox");
		await wakeInboxIfEligible(narratorId, undefined, { signal });
	},
): Promise<void> {
	if (activeDatabaseBackend !== "sqlite") return;
	let cursor: { checkId: string; edgeId: string } | undefined;
	while (!signal.aborted) {
		const page = db
			.select({
				checkId: workflowDeliveries.checkId,
				edgeId: workflowDeliveries.edgeId,
				recipientId: workflowDeliveries.recipientId,
			})
			.from(workflowDeliveries)
			.innerJoin(
				narratorBufferedMessages,
				and(
					eq(narratorBufferedMessages.narratorId, workflowDeliveries.recipientId),
					eq(narratorBufferedMessages.recipientMessageId, workflowDeliveries.recipientMessageId),
					eq(narratorBufferedMessages.state, "queued"),
				),
			)
			.where(
				and(
					eq(workflowDeliveries.state, "queued"),
					cursor
						? or(
								gt(workflowDeliveries.checkId, cursor.checkId),
								and(
									eq(workflowDeliveries.checkId, cursor.checkId),
									gt(workflowDeliveries.edgeId, cursor.edgeId),
								),
							)
						: undefined,
				),
			)
			.orderBy(asc(workflowDeliveries.checkId), asc(workflowDeliveries.edgeId))
			.limit(WAKE_PAGE_SIZE)
			.all();
		for (const recipientId of new Set(page.map((row) => row.recipientId))) {
			if (signal.aborted) return;
			try {
				await wake(recipientId);
			} catch {
				logger.warn("单个工作流收件人的启动唤醒暂缓", { narratorId: recipientId });
			}
		}
		if (page.length < WAKE_PAGE_SIZE) return;
		cursor = page.at(-1);
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
}

export function startWorkflowDispatch(recoverWakes: boolean): void {
	if (activeDatabaseBackend !== "sqlite" || runtime.controller) return;
	runtime.context = new AsyncResource("workflowDispatch");
	runtime.controller = new AbortController();
	scheduleDispatch();
	if (recoverWakes) {
		const { signal } = runtime.controller;
		void trackCommunicationWork(wakeQueuedWorkflowRecipientsOnStartup(signal)).catch(() => {
			logger.warn("工作流恢复唤醒暂缓");
		});
	}
}

export function stopWorkflowDispatch(): void {
	runtime.controller?.abort();
	if (runtime.timer) clearTimeout(runtime.timer);
	runtime.timer = null;
	runtime.context?.emitDestroy();
	runtime.context = null;
}
