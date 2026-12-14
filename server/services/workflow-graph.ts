import {
	WORKFLOW_LIMITS as L,
	type WorkflowEdgeInput,
	type WorkflowGraph,
	type WorkflowGraphMutation,
	type WorkflowNavigationMutation,
	type WorkflowNavigationRoot,
	type WorkflowNode,
} from "@shared/workflow";
import { and, asc, desc, eq, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import { activeDatabaseBackend, db } from "../db";
import {
	narrators,
	workflowChecks,
	workflowDeliveries,
	workflowEdges,
	workflowEdgeTypes,
	workflowMembers,
	workflowNavigationPreferences,
	workflows,
} from "../db/schema";
import { AppError, NotFoundError, ValidationError } from "../lib/errors";
import { generateId } from "../lib/id";
import { FOLLOW_DEFAULT_MODEL, getSettingsRevision } from "../lib/settings";
import { type NarratorPrincipal, narratorReadableWhere } from "./narrator-acl";
import {
	assertCommunicationAccessTx,
	currentCommunicationPrincipalTx,
} from "./narrator-communication/access";
import { communicationWritePredicate } from "./narrator-communication/predicates";
import { publishCommunicationChanged } from "./narrator-communication/service";
import type { NarratorCreationTransaction as Tx } from "./narrator-service";
import { getNarratorRuntimeModel } from "./narrator-session-state";
import { workflowConflict } from "./workflow-git";

export function requireWorkflowBackend(): void {
	if (activeDatabaseBackend !== "sqlite") {
		throw new AppError(
			"The workflow adapter is not available on this backend",
			503,
			"WORKFLOW_UNSUPPORTED",
		);
	}
}

function accessibleRoot(id: string, candidate: NarratorPrincipal) {
	const principal = currentCommunicationPrincipalTx(db, candidate.userId);
	assertCommunicationAccessTx(db, id, principal, "read");
	const root = db
		.select({ workflow: workflows, title: narrators.title, status: narrators.status })
		.from(workflows)
		.innerJoin(narrators, eq(narrators.id, workflows.rootId))
		.where(eq(workflows.rootId, id))
		.get();
	if (!root) throw new NotFoundError("Workflow", id);
	return { principal, ...root };
}

function narratorWritePredicate(principal: NarratorPrincipal) {
	const writable = communicationWritePredicate("narrators", principal);
	const parts = writable.sql.split("?");
	const statement = sql.empty();
	for (const [index, part] of parts.entries()) {
		if (index) statement.append(sql`${writable.params[index - 1]}`);
		statement.append(sql.raw(part));
	}
	return statement;
}

export function workflowSourceModelOf(source: { id: string; model: string | null }): string {
	const model = source.model?.trim() || FOLLOW_DEFAULT_MODEL;
	const observation = getNarratorRuntimeModel(source.id, model);
	return observation?.settingsRevision === getSettingsRevision()
		? (observation?.concreteValue ?? model)
		: model;
}

const memberColumns = {
	id: workflowMembers.narratorId,
	rootId: workflowMembers.rootId,
	model: narrators.model,
	title: narrators.title,
	branch: workflowMembers.branch,
	label: workflowMembers.label,
	status: narrators.status,
	state: workflowMembers.state,
	x: workflowMembers.x,
	y: workflowMembers.y,
};

function workflowMemberTitle(row: {
	id: string;
	rootId: string;
	title: string | null;
	label: string | null;
}): string {
	return row.title || (row.id !== row.rootId ? row.label : null) || row.id;
}

function nodeOf(row: {
	id: string;
	rootId: string;
	model: string | null;
	title: string | null;
	branch: string | null;
	label: string | null;
	status: string;
	state: string;
	canWrite: boolean;
	x: number;
	y: number;
}): WorkflowNode {
	const role = row.id === row.rootId ? "root" : "worktree";
	const available = row.state === "active" && row.status !== "archived";
	return {
		id: row.id,
		role,
		title: workflowMemberTitle(row),
		model: workflowSourceModelOf(row),
		branch: row.branch,
		status: row.status,
		available,
		canRename: role === "worktree" && available && row.canWrite,
		canEdit: available && row.canWrite,
		x: row.x,
		y: row.y,
	};
}

export function readWorkflowNavigation(
	ids: string[],
	candidate: NarratorPrincipal,
): WorkflowNavigationRoot[] {
	if (activeDatabaseBackend !== "sqlite" || ids.length === 0) return [];
	return readNavigation(db, ids, candidate);
}

function readNavigation(
	tx: Pick<Tx, "all" | "select">,
	ids: string[],
	candidate: NarratorPrincipal,
) {
	const principal = currentCommunicationPrincipalTx(tx, candidate.userId);
	const writable = narratorWritePredicate(principal);
	const roots = tx
		.select({
			id: workflows.rootId,
			canWrite: sql<boolean>`CASE WHEN ${writable} THEN 1 ELSE 0 END`.mapWith(Boolean),
		})
		.from(workflows)
		.innerJoin(narrators, eq(narrators.id, workflows.rootId))
		.where(
			and(
				inArray(workflows.rootId, ids),
				ne(narrators.status, "archived"),
				narratorReadableWhere(principal),
			),
		)
		.limit(L.navigationRoots)
		.all()
		.map((row): WorkflowNavigationRoot => ({ ...row, children: [] }));
	if (!roots.length) return [];
	const byId = new Map(roots.map((root) => [root.id, root]));
	const children = tx
		.select({
			id: workflowMembers.narratorId,
			rootId: workflowMembers.rootId,
			title: narrators.title,
			label: workflowMembers.label,
			status: narrators.status,
		})
		.from(workflowMembers)
		.innerJoin(narrators, eq(narrators.id, workflowMembers.narratorId))
		.where(
			and(
				inArray(workflowMembers.rootId, [...byId.keys()]),
				eq(workflowMembers.state, "active"),
				isNotNull(workflowMembers.registration),
				ne(narrators.status, "archived"),
				narratorReadableWhere(principal),
			),
		)
		.orderBy(
			asc(workflowMembers.rootId),
			asc(workflowMembers.label),
			asc(workflowMembers.narratorId),
		)
		.limit(L.navigationRoots * (L.members - 1))
		.all();
	for (const row of children) {
		const list = byId.get(row.rootId)?.children;
		if (list && list.length < L.members - 1) {
			list.push({ id: row.id, title: workflowMemberTitle(row), status: row.status });
		}
	}
	const preferences = tx
		.select()
		.from(workflowNavigationPreferences)
		.where(
			and(
				eq(workflowNavigationPreferences.userId, principal.userId),
				inArray(workflowNavigationPreferences.rootId, [...byId.keys()]),
			),
		)
		.limit(L.navigationRoots)
		.all();
	for (const preference of preferences) {
		const root = byId.get(preference.rootId);
		if (!root) continue;
		const order = new Map(preference.order.map((id, index) => [id, index]));
		const pinned = new Set(preference.pinned);
		root.orderRevision = preference.revision;
		root.children = root.children
			.map((child) => (pinned.has(child.id) ? { ...child, pinned: true } : child))
			.sort(
				(a, b) =>
					Number(!!b.pinned) - Number(!!a.pinned) ||
					(order.get(a.id) ?? L.members) - (order.get(b.id) ?? L.members),
			);
	}
	return roots;
}

export function changeWorkflowNavigation(
	rootId: string,
	candidate: NarratorPrincipal,
	input: WorkflowNavigationMutation,
) {
	requireWorkflowBackend();
	return db.transaction((tx) => {
		const [root] = readNavigation(tx, [rootId], candidate);
		if (!root) throw new NotFoundError("Workflow", rootId);
		const revision = root.orderRevision ?? 0;
		if (input.expectedRevision !== revision) throw workflowConflict("Workflow navigation changed");
		const child = root.children.find((item) => item.id === input.childId);
		if (!child) throw new NotFoundError("Workflow member", input.childId);
		const pinned = new Set(root.children.flatMap((item) => (item.pinned ? [item.id] : [])));
		const order = root.children.filter((item) => item.id !== child.id).map((item) => item.id);
		if (input.kind === "pin") {
			if (input.pinned === pinned.has(child.id)) return root;
			if (input.pinned) pinned.add(child.id);
			else pinned.delete(child.id);
			order.unshift(child.id);
		} else {
			if (input.beforeId === child.id) return root;
			const before = root.children.find((item) => item.id === input.beforeId);
			if (input.beforeId && (!before || !!before.pinned !== !!child.pinned)) {
				throw new ValidationError("Invalid workflow navigation target");
			}
			order.splice(before ? order.indexOf(before.id) : order.length, 0, child.id);
		}
		const next = { order, pinned: [...pinned], revision: revision + 1 };
		tx.insert(workflowNavigationPreferences)
			.values({ userId: candidate.userId, rootId, ...next })
			.onConflictDoUpdate({
				target: [workflowNavigationPreferences.userId, workflowNavigationPreferences.rootId],
				set: next,
			})
			.run();
		return readNavigation(tx, [rootId], candidate)[0];
	});
}

export function readWorkflowGraph(id: string, candidate: NarratorPrincipal): WorkflowGraph {
	requireWorkflowBackend();
	const { principal, status, workflow } = accessibleRoot(id, candidate);
	const writable = narratorWritePredicate(principal);
	const canWrite = !!db
		.select({ id: narrators.id })
		.from(narrators)
		.where(and(eq(narrators.id, id), writable))
		.get();
	const rows = db
		.select({
			...memberColumns,
			canWrite: sql<boolean>`CASE WHEN ${writable} THEN 1 ELSE 0 END`.mapWith(Boolean),
		})
		.from(workflowMembers)
		.innerJoin(narrators, eq(narrators.id, workflowMembers.narratorId))
		.where(and(eq(workflowMembers.rootId, id), narratorReadableWhere(principal)))
		.orderBy(asc(workflowMembers.label), asc(workflowMembers.narratorId))
		.limit(L.members)
		.all();
	const projectNode = (row: (typeof rows)[number]) =>
		nodeOf({ ...row, canWrite: canWrite && row.canWrite });
	const visible = rows.filter(
		(row) =>
			row.id !== id &&
			(row.state === "archived" || row.state === "removing" || row.status === "archived"),
	);
	const archived = visible.map(projectNode);
	const archivedIds = new Set(archived.map((node) => node.id));
	const nodes = rows
		.filter((row) => row.state !== "missing" && !archivedIds.has(row.id))
		.map(projectNode);
	const nodeIds = nodes.map((node) => node.id);
	const edges = nodeIds.length
		? db
				.select({
					id: workflowEdges.id,
					fromId: workflowEdges.fromId,
					toId: workflowEdges.toId,
					typeId: workflowEdges.typeId,
					prompt: workflowEdges.prompt,
					revision: workflowEdges.revision,
					rule: workflowEdges.rule,
				})
				.from(workflowEdges)
				.where(
					and(
						eq(workflowEdges.rootId, id),
						inArray(workflowEdges.fromId, nodeIds),
						inArray(workflowEdges.toId, nodeIds),
					),
				)
				.orderBy(asc(workflowEdges.id))
				.limit(L.edges)
				.all()
				.map(({ rule, ...edge }) => (rule ? { ...edge, rule } : edge))
		: [];
	const types = db
		.select({ id: workflowEdgeTypes.id, name: workflowEdgeTypes.name })
		.from(workflowEdgeTypes)
		.where(eq(workflowEdgeTypes.rootId, id))
		.orderBy(asc(workflowEdgeTypes.name), asc(workflowEdgeTypes.id))
		.limit(L.types)
		.all();
	const readableIds = [...nodeIds, ...archivedIds];
	const checks = readableIds.length
		? db
				.select({
					id: workflowChecks.id,
					narratorId: workflowChecks.narratorId,
					status: workflowChecks.status,
					sent: workflowChecks.sent,
					error: workflowChecks.error,
					createdAt: workflowChecks.createdAt,
				})
				.from(workflowChecks)
				.where(and(eq(workflowChecks.rootId, id), inArray(workflowChecks.narratorId, readableIds)))
				.orderBy(desc(workflowChecks.createdAt), desc(workflowChecks.id))
				.limit(12)
				.all()
		: [];
	const deliveries = checks.length
		? db
				.select({
					checkId: workflowDeliveries.checkId,
					edgeId: workflowDeliveries.edgeId,
					recipientId: workflowDeliveries.recipientId,
					state: workflowDeliveries.state,
				})
				.from(workflowDeliveries)
				.where(
					and(
						inArray(
							workflowDeliveries.checkId,
							checks.map((check) => check.id),
						),
						inArray(workflowDeliveries.recipientId, readableIds),
					),
				)
				.limit(96)
				.all()
		: [];
	return {
		rootId: id,
		revision: workflow.revision,
		gitState: workflow.gitState,
		canWrite: canWrite && status !== "archived",
		nodes,
		archived,
		edges,
		types,
		checks,
		deliveries,
	};
}

export function assertWorkflowMemberTx(
	tx: Pick<Tx, "select">,
	rootId: string,
	id: string,
	active: boolean,
) {
	const found = tx
		.select({ state: workflowMembers.state, status: narrators.status })
		.from(workflowMembers)
		.innerJoin(narrators, eq(narrators.id, workflowMembers.narratorId))
		.where(and(eq(workflowMembers.rootId, rootId), eq(workflowMembers.narratorId, id)))
		.get();
	if (!found) throw new NotFoundError("Workflow member", id);
	if (active && (found.state !== "active" || found.status === "archived")) {
		throw workflowConflict("Workflow member is not active", "WORKFLOW_MEMBER_INACTIVE");
	}
	return found;
}

export function advanceWorkflowRevision(tx: Tx, rootId: string) {
	tx.update(workflows)
		.set({ revision: sql`${workflows.revision} + 1` })
		.where(eq(workflows.rootId, rootId))
		.run();
}

function applyEdgeChanges(
	tx: Tx,
	rootId: string,
	pair: [string, string],
	directions: WorkflowEdgeInput[],
) {
	const [a, b] = pair;
	const pairEdges = tx
		.select()
		.from(workflowEdges)
		.where(
			and(
				eq(workflowEdges.rootId, rootId),
				or(
					and(eq(workflowEdges.fromId, a), eq(workflowEdges.toId, b)),
					and(eq(workflowEdges.fromId, b), eq(workflowEdges.toId, a)),
				),
			),
		)
		.limit(2)
		.all();
	const desired = new Map(directions.map((direction) => [direction.fromId, direction]));
	if (
		desired.size !== directions.length ||
		directions.some(
			({ fromId, toId }) => !((fromId === a && toId === b) || (fromId === b && toId === a)),
		)
	) {
		throw new ValidationError("Invalid workflow edge directions");
	}
	const edgeCount =
		tx
			.select({ count: sql<number>`count(*)` })
			.from(workflowEdges)
			.where(eq(workflowEdges.rootId, rootId))
			.get()?.count ?? 0;
	if (edgeCount - pairEdges.length + desired.size > L.edges) {
		throw workflowConflict("Workflow edge limit reached", "WORKFLOW_LIMIT");
	}
	for (const input of directions) {
		if (
			input.typeId &&
			!tx
				.select({ id: workflowEdgeTypes.id })
				.from(workflowEdgeTypes)
				.where(and(eq(workflowEdgeTypes.rootId, rootId), eq(workflowEdgeTypes.id, input.typeId)))
				.get()
		) {
			throw new ValidationError("Unknown workflow edge type");
		}
	}
	for (const edge of pairEdges) {
		const input = desired.get(edge.fromId);
		if (!input) tx.delete(workflowEdges).where(eq(workflowEdges.id, edge.id)).run();
		else if (
			input.prompt !== edge.prompt ||
			input.typeId !== edge.typeId ||
			JSON.stringify(input.rule ?? null) !== JSON.stringify(edge.rule)
		) {
			tx.update(workflowEdges)
				.set({
					prompt: input.prompt,
					typeId: input.typeId,
					rule: input.rule ?? null,
					revision: edge.revision + 1,
				})
				.where(eq(workflowEdges.id, edge.id))
				.run();
		}
		desired.delete(edge.fromId);
	}
	for (const direction of desired.values())
		tx.insert(workflowEdges)
			.values({ id: generateId(), rootId, ...direction })
			.run();
}

export function mutateWorkflowGraph(
	rootId: string,
	candidate: NarratorPrincipal,
	input: WorkflowGraphMutation,
) {
	requireWorkflowBackend();
	const changedEndpoints = db.transaction((tx) => {
		const actor = currentCommunicationPrincipalTx(tx, candidate.userId);
		assertCommunicationAccessTx(tx, rootId, actor, "write");
		const root = tx
			.select({ revision: workflows.revision })
			.from(workflows)
			.where(eq(workflows.rootId, rootId))
			.get();
		if (!root) throw new NotFoundError("Workflow", rootId);
		assertWorkflowMemberTx(tx, rootId, rootId, true);
		if (input.kind === "positions") {
			for (const { id, x, y } of input.positions) {
				assertCommunicationAccessTx(tx, id, actor, "write");
				assertWorkflowMemberTx(tx, rootId, id, true);
				tx.update(workflowMembers).set({ x, y }).where(eq(workflowMembers.narratorId, id)).run();
			}
			return [];
		}
		if (input.kind === "addType") {
			const nameFold = input.name.normalize("NFKC").toLowerCase();
			const existing = tx
				.select({ nameFold: workflowEdgeTypes.nameFold })
				.from(workflowEdgeTypes)
				.where(eq(workflowEdgeTypes.rootId, rootId))
				.limit(L.types)
				.all();
			if (existing.some((type) => type.nameFold === nameFold)) return [];
			if (existing.length >= L.types)
				throw workflowConflict("Workflow type limit reached", "WORKFLOW_LIMIT");
			tx.insert(workflowEdgeTypes)
				.values({ id: generateId(), rootId, name: input.name, nameFold })
				.run();
			advanceWorkflowRevision(tx, rootId);
			return [];
		}
		if (input.expectedRevision !== root.revision)
			throw workflowConflict("Workflow rules changed; refresh and retry");
		if (input.firstId === input.secondId)
			throw new ValidationError("A workflow edge needs two distinct members");
		const pair = [input.firstId, input.secondId] as [string, string];
		for (const id of pair) {
			assertCommunicationAccessTx(tx, id, actor, "write");
			assertWorkflowMemberTx(tx, rootId, id, input.directions.length > 0);
		}
		applyEdgeChanges(tx, rootId, pair, input.directions);
		advanceWorkflowRevision(tx, rootId);
		return pair;
	});
	publishCommunicationChanged(changedEndpoints);
	return readWorkflowGraph(rootId, candidate);
}
