import { randomUUID } from "node:crypto";
import { WORKTREE_REQUIREMENT_MAX } from "@shared/narrator-worktrees";
import { eq } from "drizzle-orm";
import { AppError } from "../lib/errors";
import type { NarratorPrincipal } from "./narrator-acl";

export const WORKTREE_NAME_TIMEOUT_MS = 5000;

export async function generateWorktreeBranchName(
	generate: ((signal: AbortSignal) => Promise<string>) | undefined,
	signal: AbortSignal,
	timeoutMs = WORKTREE_NAME_TIMEOUT_MS,
	seed = randomUUID().replaceAll("-", "").slice(0, 10),
): Promise<string> {
	const failure = () =>
		new AppError(
			"Summary-model naming failed or timed out; retry or supply a name",
			503,
			"WORKTREE_NAME_GENERATION_FAILED",
		);
	signal.throwIfAborted();
	if (!generate) throw failure();
	const controller = new AbortController();
	const combined = AbortSignal.any([signal, controller.signal]);
	const cancelled = Promise.withResolvers<never>();
	const abort = () => cancelled.reject(combined.reason);
	combined.addEventListener("abort", abort, { once: true });
	const timer = setTimeout(
		() => controller.abort(new Error("Worktree naming deadline exceeded")),
		Math.max(1, Math.min(timeoutMs, WORKTREE_NAME_TIMEOUT_MS)),
	);
	try {
		const suggestion = await Promise.race([
			Promise.resolve().then(() => generate(combined)),
			cancelled.promise,
		]);
		combined.throwIfAborted();
		const slug = suggestion.trim().toLowerCase();
		if (!/^[a-z0-9][a-z0-9-]{0,47}$/u.test(slug)) throw failure();
		return `nf/${slug}-${seed}`;
	} catch {
		signal.throwIfAborted();
		throw failure();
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
	const result = await summaryGenerate(
		subject.slice(0, WORKTREE_REQUIREMENT_MAX),
		"Return only one short lowercase ASCII kebab-case Git branch slug (1-48 characters, letters/digits/hyphens), describing this task. No prefix, quotes, markdown or explanation.",
		{ narratorId, userId: principal.userId, kind: "internal" },
		signal,
		undefined,
		undefined,
		64,
		false,
	);
	if (result.outputTruncated) throw new Error("Branch-name output was truncated");
	return result.text;
}
