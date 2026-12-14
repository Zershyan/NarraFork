import {
	WORKFLOW_LIMITS,
	type WorkflowDuty,
	type WorkflowDutySettings,
	type WorkflowPreset,
	type WorkflowPresetInput,
} from "@shared/workflow";
import { and, asc, eq, or } from "drizzle-orm";
import { db } from "../db";
import { workflowMembers, workflowPresets } from "../db/schema";
import { NotFoundError } from "../lib/errors";
import { generateId } from "../lib/id";
import type { NarratorPrincipal } from "./narrator-acl";
import {
	assertCommunicationAccessTx,
	currentCommunicationPrincipalTx,
} from "./narrator-communication/access";
import type { NarratorCreationTransaction } from "./narrator-service";
import { workflowConflict } from "./workflow-git";
import { assertWorkflowMemberTx, requireWorkflowBackend } from "./workflow-graph";

type ReadTx = Pick<NarratorCreationTransaction, "all" | "select">;

function requireRoot(tx: ReadTx, id: string, userId: string, need: "read" | "write") {
	const actor = currentCommunicationPrincipalTx(tx, userId);
	assertCommunicationAccessTx(tx, id, actor, need);
	assertWorkflowMemberTx(tx, id, id, true);
	return actor;
}

function readDuties(tx: ReadTx, rootId: string, memberId: string): WorkflowDutySettings {
	const row = tx
		.select({ duties: workflowMembers.duties, revision: workflowMembers.dutyRevision })
		.from(workflowMembers)
		.where(and(eq(workflowMembers.rootId, rootId), eq(workflowMembers.narratorId, memberId)))
		.get();
	if (!row) throw new NotFoundError("Workflow member", memberId);
	return { duties: row.duties ?? [], revision: row.revision };
}

export function readWorkflowDuties(rootId: string, memberId: string, candidate: NarratorPrincipal) {
	requireWorkflowBackend();
	const actor = requireRoot(db, rootId, candidate.userId, "read");
	assertCommunicationAccessTx(db, memberId, actor, "read");
	assertWorkflowMemberTx(db, rootId, memberId, true);
	return readDuties(db, rootId, memberId);
}

export function changeWorkflowDuties(
	rootId: string,
	memberId: string,
	candidate: NarratorPrincipal,
	input: { expectedRevision: number; duties: WorkflowDuty[] },
) {
	requireWorkflowBackend();
	return db.transaction((tx) => {
		const actor = requireRoot(tx, rootId, candidate.userId, "write");
		assertCommunicationAccessTx(tx, memberId, actor, "write");
		assertWorkflowMemberTx(tx, rootId, memberId, true);
		const revision = input.expectedRevision + 1;
		const changed = tx
			.update(workflowMembers)
			.set({ duties: input.duties, dutyRevision: revision })
			.where(
				and(
					eq(workflowMembers.rootId, rootId),
					eq(workflowMembers.narratorId, memberId),
					eq(workflowMembers.dutyRevision, input.expectedRevision),
				),
			)
			.returning({ id: workflowMembers.narratorId })
			.get();
		if (!changed) throw workflowConflict("Workflow duties changed");
		return { duties: input.duties, revision };
	});
}

function presetOf(row: typeof workflowPresets.$inferSelect): WorkflowPreset {
	return {
		id: row.id,
		name: row.name,
		scope: row.rootId ? "workflow" : "global",
		kind: row.kind,
		value: row.value,
	} as WorkflowPreset;
}

export function readWorkflowPresets(rootId: string, candidate: NarratorPrincipal) {
	requireWorkflowBackend();
	const actor = requireRoot(db, rootId, candidate.userId, "read");
	return db
		.select()
		.from(workflowPresets)
		.where(or(eq(workflowPresets.rootId, rootId), eq(workflowPresets.userId, actor.userId)))
		.orderBy(asc(workflowPresets.nameKey), asc(workflowPresets.id))
		.limit(6 * WORKFLOW_LIMITS.presetsPerKind)
		.all()
		.map(presetOf);
}

export function saveWorkflowPreset(
	rootId: string,
	candidate: NarratorPrincipal,
	input: WorkflowPresetInput,
) {
	requireWorkflowBackend();
	return db.transaction((tx) => {
		const global = input.scope === "global";
		const actor = requireRoot(tx, rootId, candidate.userId, global ? "read" : "write");
		const scope = global
			? eq(workflowPresets.userId, actor.userId)
			: eq(workflowPresets.rootId, rootId);
		const nameKey = input.name.normalize("NFKC").toLowerCase();
		const existing = tx
			.select()
			.from(workflowPresets)
			.where(and(scope, eq(workflowPresets.kind, input.kind)))
			.limit(WORKFLOW_LIMITS.presetsPerKind)
			.all();
		const sameName = existing.find((item) => item.nameKey === nameKey);
		if (sameName) {
			if (JSON.stringify(sameName.value) === JSON.stringify(input.value)) return presetOf(sameName);
			throw workflowConflict(
				"A preset with this name already exists in this scope",
				"WORKFLOW_PRESET_EXISTS",
			);
		}
		if (existing.length >= WORKFLOW_LIMITS.presetsPerKind)
			throw workflowConflict("Workflow preset limit reached", "WORKFLOW_LIMIT");
		const created = tx
			.insert(workflowPresets)
			.values({
				id: generateId(),
				rootId: global ? null : rootId,
				userId: global ? actor.userId : null,
				kind: input.kind,
				name: input.name,
				nameKey,
				value: input.value,
			})
			.returning()
			.get();
		return presetOf(created);
	});
}
