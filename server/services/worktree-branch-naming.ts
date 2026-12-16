import { randomUUID } from "node:crypto";
import { WORKTREE_REQUIREMENT_MAX } from "@shared/narrator-worktrees";
import { eq } from "drizzle-orm";
import { isCompletionLimitReason, ProviderInvalidStateError } from "../lib/agent/error-handling";
import { AppError } from "../lib/errors";
import { isProviderUnavailableError } from "../lib/provider-availability-error";
import { settings } from "../lib/settings";
import type { NarratorPrincipal } from "./narrator-acl";

const INTERACTIVE_NAME_TIMEOUT_MS = 5_000;
const BACKGROUND_NAME_TIMEOUT_MS = 45_000;

export class WorktreeBranchNameError extends AppError {
	constructor(
		readonly reason: "timeout" | "truncated" | "unavailable" | "invalid" | "generation_failed",
	) {
		super(
			"Could not generate a branch name; retry or supply a name",
			503,
			"WORKTREE_NAME_GENERATION_FAILED",
		);
	}
}

export async function generateWorktreeBranchName(
	generate: ((signal: AbortSignal) => Promise<string>) | undefined,
	signal: AbortSignal,
	options: { timeoutMs?: number; seed?: string; background?: boolean } = {},
): Promise<string> {
	signal.throwIfAborted();
	if (!generate) throw new WorktreeBranchNameError("unavailable");
	const cap = options.background ? BACKGROUND_NAME_TIMEOUT_MS : INTERACTIVE_NAME_TIMEOUT_MS;
	const controller = new AbortController();
	const combined = AbortSignal.any([signal, controller.signal]);
	const cancelled = Promise.withResolvers<never>();
	const abort = () => cancelled.reject(combined.reason);
	combined.addEventListener("abort", abort, { once: true });
	const timer = setTimeout(
		() => controller.abort(new WorktreeBranchNameError("timeout")),
		Math.max(1, Math.min(options.timeoutMs ?? cap, cap)),
	);
	try {
		const suggestion = await Promise.race([
			Promise.resolve().then(() => generate(combined)),
			cancelled.promise,
		]);
		combined.throwIfAborted();
		const slug = suggestion.trim().toLowerCase();
		if (!/^[a-z0-9][a-z0-9-]{0,47}$/u.test(slug)) throw new WorktreeBranchNameError("invalid");
		const seed = options.seed ?? randomUUID().replaceAll("-", "").slice(0, 10);
		return `nf/${slug}-${seed}`;
	} catch (error) {
		signal.throwIfAborted();
		if (error instanceof WorktreeBranchNameError) throw error;
		if (error instanceof ProviderInvalidStateError && isCompletionLimitReason(error.reason)) {
			throw new WorktreeBranchNameError("truncated");
		}
		throw new WorktreeBranchNameError(
			isProviderUnavailableError(error) ? "unavailable" : "generation_failed",
		);
	} finally {
		clearTimeout(timer);
		combined.removeEventListener("abort", abort);
		controller.abort();
	}
}

export async function requestWorktreeBranchSlug(
	principal: NarratorPrincipal,
	narratorId: string,
	requirement: string | undefined,
	signal: AbortSignal,
	options: { workflow?: boolean; fallbackModel?: string } = {},
): Promise<string> {
	let subject = requirement;
	if (subject === undefined) {
		const [{ db }, { narrators }, { readQuery }] = await Promise.all([
			import("../db"),
			import("../db/schema"),
			import("../db/worker-read"),
		]);
		const row = await readQuery(
			db.query.narrators.findFirst({
				where: eq(narrators.id, narratorId),
				columns: { title: true },
			}),
			{ executionPolicy: "worker-required", maxRows: 1, signal },
		);
		subject = row?.title ?? "new worktree task";
	}
	const { summaryGenerate } = await import("../lib/agent");
	const model = options.workflow
		? settings.agent.summaryModel.trim() || options.fallbackModel
		: undefined;
	const result = await summaryGenerate(
		subject.slice(0, WORKTREE_REQUIREMENT_MAX),
		"Return only one short lowercase ASCII kebab-case Git branch slug (1-48 characters, letters/digits/hyphens), describing this task. No prefix, quotes, markdown or explanation.",
		{ narratorId, userId: principal.userId, kind: "internal" },
		signal,
		undefined,
		model,
		options.workflow ? 4_096 : 64,
		false,
		undefined,
		undefined,
		undefined,
		options.workflow ? { maxRetries: 1 } : undefined,
	);
	if (result.outputTruncated) throw new WorktreeBranchNameError("truncated");
	return result.text;
}
