import {
	sameWorkflowPresetValue,
	WORKFLOW_LIMITS,
	type WorkflowDuty,
	type WorkflowDutyPresetUpdate,
	type WorkflowDutySettings,
	type WorkflowGlobalPresetUpdate,
	type WorkflowPreset,
	type WorkflowPresetInput,
} from "@shared/workflow";
import { and, asc, eq, isNull, or } from "drizzle-orm";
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

function presetOwner(tx: ReadTx, rootId: string | null, userId: string) {
	const actor =
		rootId === null
			? currentCommunicationPrincipalTx(tx, userId)
			: requireRoot(tx, rootId, userId, "read");
	return and(eq(workflowPresets.userId, actor.userId), isNull(workflowPresets.rootId));
}

export function readWorkflowPresets(rootId: string | null, candidate: NarratorPrincipal) {
	requireWorkflowBackend();
	const personal = presetOwner(db, rootId, candidate.userId);
	return db
		.select()
		.from(workflowPresets)
		.where(rootId === null ? personal : or(eq(workflowPresets.rootId, rootId), personal))
		.orderBy(asc(workflowPresets.nameKey), asc(workflowPresets.id))
		.limit((rootId === null ? 3 : 6) * WORKFLOW_LIMITS.presetsPerKind)
		.all()
		.map(presetOf);
}

const workflowPresetNameKey = (name: string) => name.normalize("NFKC").toLowerCase();
const workflowPresetNameConflict = () =>
	workflowConflict(
		"A preset with this name already exists in this scope",
		"WORKFLOW_PRESET_EXISTS",
	);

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
		const nameKey = workflowPresetNameKey(input.name);
		const existing = tx
			.select()
			.from(workflowPresets)
			.where(and(scope, eq(workflowPresets.kind, input.kind)))
			.limit(WORKFLOW_LIMITS.presetsPerKind)
			.all();
		const sameName = existing.find((item) => item.nameKey === nameKey);
		if (sameName) {
			if (sameWorkflowPresetValue(sameName.value, input.value)) return presetOf(sameName);
			throw workflowPresetNameConflict();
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

export function updateGlobalDutyPreset(
	rootId: string,
	presetId: string,
	candidate: NarratorPrincipal,
	input: WorkflowDutyPresetUpdate,
) {
	return updateGlobalWorkflowPreset(rootId, presetId, candidate, {
		kind: "duty",
		name: input.name,
		value: input.text,
		expected: { name: input.expected.name, value: input.expected.text },
	});
}

export function updateGlobalWorkflowPreset(
	rootId: string | null,
	presetId: string,
	candidate: NarratorPrincipal,
	input: WorkflowGlobalPresetUpdate,
) {
	requireWorkflowBackend();
	return db.transaction((tx) => {
		const owner = and(
			presetOwner(tx, rootId, candidate.userId),
			eq(workflowPresets.kind, input.kind),
		);
		const target = and(owner, eq(workflowPresets.id, presetId));
		const current = tx.select().from(workflowPresets).where(target).get();
		if (!current) throw new NotFoundError("Workflow preset", presetId);
		if (current.name === input.name && sameWorkflowPresetValue(current.value, input.value))
			return presetOf(current);
		if (
			current.name !== input.expected.name ||
			!sameWorkflowPresetValue(current.value, input.expected.value)
		)
			throw workflowConflict("The workflow preset changed", "WORKFLOW_PRESET_CHANGED");
		const nameKey = workflowPresetNameKey(input.name);
		if (nameKey !== current.nameKey) {
			const duplicate = tx
				.select({ id: workflowPresets.id })
				.from(workflowPresets)
				.where(and(owner, eq(workflowPresets.nameKey, nameKey)))
				.get();
			if (duplicate) throw workflowPresetNameConflict();
		}
		const updated = tx
			.update(workflowPresets)
			.set({ name: input.name, nameKey, value: input.value })
			.where(target)
			.returning()
			.get();
		if (!updated) throw new NotFoundError("Workflow preset", presetId);
		return presetOf(updated);
	});
}
