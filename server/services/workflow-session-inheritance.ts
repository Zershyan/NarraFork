import { createHash } from "node:crypto";
import type { WorkflowSessionConfigPart } from "@shared/workflow";
import { eq } from "drizzle-orm";
import { narrators } from "../db/schema";
import { getDisabledToolSet } from "../lib/narrator-custom-traits";
import { normalizeLegacyPermissionMode } from "../lib/permission-modes";
import { getUserLanguage } from "../lib/prompt-i18n";
import { splitBehaviorFence } from "./behavior-fence-sop";
import {
	type SpecSessionSeedFile,
	seedSpecSessionInTransaction,
} from "./knowledge/sqlite-write-store";
import type { CreateNarratorInput, NarratorCreationTransaction } from "./narrator-service";
import { processEditText } from "./outline/edit-text-runner";
import { isOutlineEnabled } from "./outline/feature";
import { OUTLINE_BEHAVIOR_ALIAS, OUTLINE_LIMITS, OUTLINE_TASKS_PAGE_ALIAS } from "./outline/model";
import { OUTLINE_TASKS_PAGE_TITLE } from "./outline/person-tasks";
import { loadBodiesWithin, OutlinePageTooLargeError, readSubtree } from "./outline/read";
import { outlineStore } from "./outline/store";
import { applyOutlineSessionSeedInTransaction } from "./outline/store/sqlite-store";
import { breadthFirst, buildTree } from "./outline/tree";
import { type OutlineOp, prepareOutlineSessionSeed } from "./outline/write";
import { specIndexSid } from "./plugin-spec-compat";
import { parseSpecTasksDocument, serializeSpecTasksDocument } from "./spec-task-service";
import {
	MAX_SPEC_FILE_CHARS,
	readSpecSessionConfigFiles,
	type SpecSessionConfigPath,
} from "./spec-vfs-service";
import { dropSpecLossAttachBlocks, findBehaviorPage } from "./task-source/outline-behavior";
import { isPluginRulesSid } from "./task-source/outline-plugin-rules";
import { resolveNarratorRuntimePolicy } from "./trait-layer-service";
import { workflowConflict } from "./workflow-git";

const documentParts = ["behaviorFence", "tasks", "index"] as const;
const specPaths = {
	behaviorFence: "behavior_fence",
	tasks: "tasks.json",
	index: "index.md",
} as const satisfies Record<Part, SpecSessionConfigPath>;
const maxSpecSeedBytes = 512 * 1024;
const maxInheritedTools = 512;
type Part = (typeof documentParts)[number];
type Insert = Extract<OutlineOp, { op: "insert" }>;
type Source = Pick<
	typeof narrators.$inferSelect,
	"id" | "taskBackend" | "permissionMode" | "enabledTools" | "traits"
>;

const tooLarge = () =>
	workflowConflict("Selected session configuration is too large", "WORKFLOW_INHERIT_LIMIT");
const sourceChanged = () =>
	workflowConflict("Source session settings changed", "WORKFLOW_SOURCE_CONFIG_CHANGED");
const effectiveBackend = (source: Source["taskBackend"]) =>
	source === "outline" && isOutlineEnabled() ? "outline" : "spec";

async function prepareSpecFiles(
	sourceId: string,
	parts: readonly Part[],
	signal: AbortSignal,
): Promise<SpecSessionSeedFile[]> {
	const source = await readSpecSessionConfigFiles(
		sourceId,
		parts.map((part) => specPaths[part]),
		signal,
	);
	let bytes = 0;
	const files: SpecSessionSeedFile[] = [];
	for (const part of parts) {
		const path = specPaths[part];
		const original = source.get(path);
		if (original === undefined) continue;
		if (original === null || original.length > MAX_SPEC_FILE_CHARS) throw tooLarge();
		let content: string;
		if (part === "tasks") {
			const tasks = parseSpecTasksDocument(original)
				.tasks.filter(({ status }) => status !== "done")
				.map(({ text }) => ({ text, status: "todo" as const }));
			if (!tasks.length) continue;
			content = serializeSpecTasksDocument({ tasks });
		} else {
			content = part === "behaviorFence" ? splitBehaviorFence(original).own : original;
		}
		if (!content.trim()) continue;
		bytes += Buffer.byteLength(content);
		if (bytes > maxSpecSeedBytes) throw tooLarge();
		files.push({ path, content, contentHash: createHash("sha256").update(content).digest("hex") });
	}
	return files;
}

async function copyOutlinePage(pageId: string, behavior: boolean): Promise<Insert[]> {
	const subtree = await readSubtree(pageId).catch((error: unknown) => {
		throw error instanceof OutlinePageTooLargeError ? tooLarge() : error;
	});
	if (!subtree || subtree.root.parentId !== null) throw sourceChanged();
	if (subtree.state.truncated) throw tooLarge();
	if (behavior) {
		dropSpecLossAttachBlocks(subtree.root, { rulesOnly: true });
		const pending = [subtree.root];
		for (const node of pending) {
			node.children = node.children.filter(({ sid }) => !isPluginRulesSid(sid));
			pending.push(...node.children);
		}
	}
	const nodes = breadthFirst(subtree.root, "facts", OUTLINE_LIMITS.maxOps + 1);
	if (nodes.length > OUTLINE_LIMITS.maxOps) throw tooLarge();
	await loadBodiesWithin(subtree.state, nodes, OUTLINE_LIMITS.maxTransactionBodyBytes);
	return nodes.map((node) => {
		if (node.content === null) throw tooLarge();
		return {
			op: "insert",
			tempId: node.id,
			sid: node.sid,
			parent: node.parentId ? { tempId: node.parentId } : null,
			content: node.content,
			...(node === subtree.root && behavior ? { alias: OUTLINE_BEHAVIOR_ALIAS } : {}),
		};
	});
}

async function prepareOutlineOps(
	sourceId: string,
	parts: readonly Part[],
	userId: string,
): Promise<Insert[]> {
	const space = await outlineStore.findSpace({ kind: "session", narratorId: sourceId });
	if (!space) return [];
	const behavior =
		parts.includes("behaviorFence") || parts.includes("tasks")
			? await findBehaviorPage(space.id)
			: null;
	const ops: Insert[] = [];
	if (behavior && parts.includes("behaviorFence"))
		ops.push(...(await copyOutlinePage(behavior.id, true)));
	if (parts.includes("index")) {
		const [index] = await outlineStore.getBlockMetas(space.id, { sids: [specIndexSid()] });
		if (index && !index.deleted && index.parentId === null)
			ops.push(...(await copyOutlinePage(index.id, false)));
	}
	if (parts.includes("tasks")) {
		const rows = await outlineStore.listOpenTasks(space.id, OUTLINE_LIMITS.maxOps + 1, {
			excludePageIds: behavior ? [behavior.id] : [],
		});
		if (ops.length + rows.length + Number(rows.length > 0) > OUTLINE_LIMITS.maxOps)
			throw tooLarge();
		if (rows.length) {
			const nodes = [...buildTree(rows).values()];
			await loadBodiesWithin(
				{ current: true, seq: space.nextSeq - 1 },
				nodes,
				OUTLINE_LIMITS.maxTransactionBodyBytes,
			);
			ops.push({
				op: "insert",
				parent: null,
				tempId: "inherited-tasks",
				alias: OUTLINE_TASKS_PAGE_ALIAS,
				content: OUTLINE_TASKS_PAGE_TITLE[await getUserLanguage(userId)],
			});
			for (const node of nodes) {
				if (node.content === null) throw tooLarge();
				ops.push({
					op: "insert",
					parent: { tempId: "inherited-tasks" },
					content: node.content,
					task: { status: "todo", assignee: null, depends: [] },
				});
			}
		}
	}
	if (
		ops.length > OUTLINE_LIMITS.maxOps ||
		ops.reduce((bytes, op) => bytes + Buffer.byteLength(op.content), 0) >
			OUTLINE_LIMITS.maxTransactionBodyBytes
	)
		throw tooLarge();
	return ops;
}

export interface WorkflowSessionInheritance {
	settings: Pick<
		CreateNarratorInput,
		"permissionMode" | "initialEnabledTools" | "initialDisabledTools" | "taskBackend"
	>;
	seed?: (tx: NarratorCreationTransaction) => void;
}

export async function prepareWorkflowSessionInheritance(
	source: Source,
	childId: string,
	selected: readonly WorkflowSessionConfigPart[],
	userId: string,
	signal: AbortSignal,
): Promise<WorkflowSessionInheritance> {
	signal.throwIfAborted();
	const parts = new Set(selected);
	const documents = documentParts.filter((part) => parts.has(part));
	const settings: WorkflowSessionInheritance["settings"] = {};
	if (parts.has("tools")) {
		settings.initialEnabledTools = source.enabledTools ?? [];
		settings.initialDisabledTools = [...getDisabledToolSet(source.traits)];
		if (
			settings.initialEnabledTools.length + settings.initialDisabledTools.length >
			maxInheritedTools
		)
			throw tooLarge();
	}
	if (parts.has("permissionMode")) {
		const policy = await resolveNarratorRuntimePolicy(source.id, userId);
		settings.permissionMode = policy.tools.readOnly
			? "readOnly"
			: normalizeLegacyPermissionMode(source.permissionMode);
	}
	signal.throwIfAborted();
	if (!documents.length) return { settings };
	const taskBackend = effectiveBackend(source.taskBackend);
	settings.taskBackend = taskBackend;
	let apply: NonNullable<WorkflowSessionInheritance["seed"]>;
	if (taskBackend === "outline") {
		const ops = await prepareOutlineOps(source.id, documents, userId);
		const canonical = ops.length
			? await processEditText(
					{ kind: "rewrite", contents: ops.map((op) => op.content), targets: {} },
					{ signal },
				)
			: [];
		const seed = await prepareOutlineSessionSeed(childId, userId, ops, canonical);
		apply = (tx) => {
			if (seed) applyOutlineSessionSeedInTransaction(tx, seed);
		};
	} else {
		const files = await prepareSpecFiles(source.id, documents, signal);
		apply = (tx) => seedSpecSessionInTransaction(tx, childId, files);
	}
	signal.throwIfAborted();
	return {
		settings,
		seed: (tx) => {
			const latest = tx
				.select({ backend: narrators.taskBackend })
				.from(narrators)
				.where(eq(narrators.id, source.id))
				.get();
			if (
				!latest ||
				latest.backend !== source.taskBackend ||
				effectiveBackend(latest.backend) !== taskBackend
			)
				throw sourceChanged();
			apply(tx);
		},
	};
}
