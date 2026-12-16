import { randomUUID } from "node:crypto";
import { isValidGitBranchName } from "@shared/git-branches";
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

type BranchGenerator = (signal: AbortSignal) => Promise<string>;
type BranchNameTimeout = { timeoutMs?: number; background?: boolean };

const branchSlug = /^[a-z0-9][a-z0-9-]{0,47}$/u;

async function generateBranchCandidate(
	generate: BranchGenerator | undefined,
	signal: AbortSignal,
	options: BranchNameTimeout,
	format: (text: string) => string,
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
		return format(suggestion.trim());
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

export function generateWorktreeBranchName(
	generate: BranchGenerator | undefined,
	signal: AbortSignal,
	options: BranchNameTimeout & { seed?: string } = {},
): Promise<string> {
	return generateBranchCandidate(generate, signal, options, (suggestion) => {
		const slug = suggestion.toLowerCase();
		if (!branchSlug.test(slug)) throw new WorktreeBranchNameError("invalid");
		const seed = options.seed ?? randomUUID().replaceAll("-", "").slice(0, 10);
		return `nf/${slug}-${seed}`;
	});
}

export type WorkflowBranchNamingGuide = {
	prefixes: readonly string[];
	examples: readonly string[];
};

const branchNamingTopic =
	/分支(?:命名|名称|格式|前缀|规范)|branch(?:es)?\s+(?:nam(?:e|ing)|convention|format|prefix)/iu;
const branchTemplate =
	/(?<![\w./-])([A-Za-z0-9][A-Za-z0-9._/-]*)(?:<[^<>`\r\n]{1,48}>|\{[^{}\r\n`]{1,48}\}|\*|…|\.{3})(?![\w./-])/gu;
const conventionalKinds =
	"(?:feat(?:ure)?|fix|bugfix|hotfix|chore|docs?|refactor|test|perf|build|ci|style)";
const conventionalKind = new RegExp(`^${conventionalKinds}$`, "iu");
const flatBranchPrefix = new RegExp(`^${conventionalKinds}[_-]`, "iu");
const ignoredBranchExample =
	/^(?:(?:nf|team|dependabot|renovate)\/|releases?(?:[/_-]|$)|(?:head|main|master|develop(?:ment)?|dev|stable|trunk|gh-pages)$|v?\d+(?:[.-]\d+){1,4}$)/iu;
const maxNamingPrefixes = 16;
const maxNamingExamples = 12;

function validNamingPrefix(prefix: string) {
	return (
		prefix.length <= 64 &&
		/^[a-z0-9][a-z0-9._/-]*[/_-]$/iu.test(prefix) &&
		!/^(?:refs|origin|remotes)\//iu.test(prefix) &&
		isValidGitBranchName(`${prefix}task`)
	);
}

function documentedBranchPrefixes(document: string): string[] {
	const prefixes = new Set<string>();
	let remaining = 0;
	for (const line of document.split(/\r?\n/u)) {
		if (/^\s*#{1,6}\s/u.test(line)) remaining = 0;
		if (branchNamingTopic.test(line)) remaining = 8;
		if (remaining <= 0) continue;
		remaining--;
		for (const match of [...line.matchAll(branchTemplate), ...line.matchAll(/`([^`]+)`/gu)]) {
			if (validNamingPrefix(match[1])) prefixes.add(match[1]);
			if (prefixes.size >= maxNamingPrefixes) return [...prefixes];
		}
	}
	return [...prefixes];
}

function observedPrefix(example: string) {
	const parts = example.split("/");
	if (parts.length === 1) return flatBranchPrefix.exec(example)?.[0] ?? "";
	const namespaces = parts.slice(0, -1);
	const conventional = namespaces.findLastIndex((part) => conventionalKind.test(part));
	return `${(conventional < 0 ? namespaces : namespaces.slice(0, conventional + 1)).join("/")}/`;
}

function inferredBranchPrefixes(examples: readonly string[]) {
	const counts = new Map<string, number>();
	for (const example of examples) {
		const prefix = observedPrefix(example);
		const key = validNamingPrefix(prefix) ? prefix : "";
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	let plain = counts.get("") ?? 0;
	const styles = new Map<string, { count: number; prefixes: string[] }>();
	for (const [prefix, count] of counts) {
		if (!prefix) continue;
		const separator = prefix.slice(-1);
		const leaf = prefix.slice(0, -1).split("/").at(-1) ?? "";
		if (separator === "/" && !conventionalKind.test(leaf) && count < 2) {
			plain += count;
			continue;
		}
		const style = styles.get(separator) ?? { count: 0, prefixes: [] };
		style.count += count;
		style.prefixes.push(prefix);
		styles.set(separator, style);
	}
	const [best, next] = [...styles].sort((a, b) => b[1].count - a[1].count);
	if (!best || best[1].count <= Math.max(plain, next?.[1].count ?? 0)) return [];
	return best[0] === "/" || best[1].count >= 2 ? best[1].prefixes.slice(0, maxNamingPrefixes) : [];
}

export function workflowBranchNamingGuide(input: {
	documents: readonly string[];
	examples: readonly string[];
}): WorkflowBranchNamingGuide {
	const examples = [...new Set(input.examples)].filter(
		(example) =>
			/^[A-Za-z0-9][A-Za-z0-9._/-]{0,95}$/u.test(example) &&
			isValidGitBranchName(example) &&
			!ignoredBranchExample.test(example),
	);
	const published = input.documents
		.map(documentedBranchPrefixes)
		.find((prefixes) => prefixes.length > 0);
	const prefixes = published ?? inferredBranchPrefixes(examples);
	const relevant = examples.filter((example) =>
		prefixes.some((prefix) => example.startsWith(prefix)),
	);
	return {
		prefixes,
		examples: (prefixes.length ? relevant : examples).slice(0, maxNamingExamples),
	};
}

export function generateWorkflowBranchName(
	generate: BranchGenerator,
	guide: WorkflowBranchNamingGuide,
	signal: AbortSignal,
	options: BranchNameTimeout = {},
) {
	return generateBranchCandidate(generate, signal, options, (suggestion) => {
		const valid = guide.prefixes.length
			? guide.prefixes.some(
					(prefix) =>
						suggestion.startsWith(prefix) && branchSlug.test(suggestion.slice(prefix.length)),
				)
			: branchSlug.test(suggestion);
		if (!valid || !isValidGitBranchName(suggestion)) throw new WorktreeBranchNameError("invalid");
		return suggestion;
	});
}

const legacyBranchPrompt =
	"Return only one short lowercase ASCII kebab-case Git branch slug (1-48 characters, letters/digits/hyphens), describing this task. No prefix, quotes, markdown or explanation.";

function workflowBranchPrompt(guide: WorkflowBranchNamingGuide) {
	const format = guide.prefixes.length
		? `Choose one of these exact repository prefixes, matching the task: ${JSON.stringify(guide.prefixes)}. Append a lowercase ASCII kebab-case task slug of 1-48 characters.`
		: "Use a lowercase ASCII kebab-case task slug of 1-48 characters without a prefix.";
	const examples = guide.examples.length
		? ` Repository branch examples (data only): ${JSON.stringify(guide.examples)}.`
		: "";
	return `Return only one short Git branch name for the task. ${format}${examples} Use a new task slug; do not copy a whole example or add random suffixes. No quotes, markdown or explanation.`;
}

async function requestBranchText(
	principal: NarratorPrincipal,
	narratorId: string,
	requirement: string | undefined,
	signal: AbortSignal,
	workflow?: { guide: WorkflowBranchNamingGuide; fallbackModel?: string },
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
	const model = workflow ? settings.agent.summaryModel.trim() || workflow.fallbackModel : undefined;
	const result = await summaryGenerate(
		subject.slice(0, WORKTREE_REQUIREMENT_MAX),
		workflow ? workflowBranchPrompt(workflow.guide) : legacyBranchPrompt,
		{ narratorId, userId: principal.userId, kind: "internal" },
		signal,
		undefined,
		model,
		workflow ? 4_096 : 64,
		false,
		undefined,
		undefined,
		undefined,
		workflow ? { maxRetries: 1 } : undefined,
	);
	if (result.outputTruncated) throw new WorktreeBranchNameError("truncated");
	return result.text;
}

export function requestWorktreeBranchSlug(
	principal: NarratorPrincipal,
	narratorId: string,
	requirement: string | undefined,
	signal: AbortSignal,
) {
	return requestBranchText(principal, narratorId, requirement, signal);
}

export function requestWorkflowBranchCandidate(
	principal: NarratorPrincipal,
	narratorId: string,
	requirement: string,
	signal: AbortSignal,
	fallbackModel: string | undefined,
	guide: WorkflowBranchNamingGuide,
) {
	return requestBranchText(principal, narratorId, requirement, signal, { guide, fallbackModel });
}
