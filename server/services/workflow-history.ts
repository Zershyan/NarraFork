import { and, desc, eq, notInArray } from "drizzle-orm";
import { narratorMessages, narrators, narratorMessageRefs as refs } from "../db/schema";
import { AppError } from "../lib/errors";
import { generateId } from "../lib/id";
import type { Locale } from "../lib/prompt-i18n";
import { newEnvelopeColumns } from "./narrator-block-sync";
import { insertEnvelope } from "./narrator-body-writes";
import {
	assertCommunicationAccessTx,
	currentCommunicationPrincipalTx,
} from "./narrator-communication/access";
import { snapshotMutableForkMessagesTx } from "./narrator-persistence";
import { claimNextRefSeq, initializeRefSeqFloor } from "./narrator-refs/seq-store";
import type { NarratorCreationTransaction } from "./narrator-service";

const MAX_SHARED_REFS = 500;

type Source = Pick<typeof narrators.$inferSelect, "id" | "messageVersion" | "contextSummary">;

export async function summarizeWorkflowHistory(
	source: Source,
	actorId: string,
	locale: Locale,
	signal: AbortSignal,
) {
	const { narratorContext } = await import("./narrator-context");
	return narratorContext.generateContextSummary(source.id, locale, {
		userId: actorId,
		throwOnFailure: true,
		signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
	});
}

function attachWorkflowSummary(tx: NarratorCreationTransaction, childId: string, summary: string) {
	const id = generateId();
	insertEnvelope(tx, {
		...newEnvelopeColumns(childId),
		id,
		narratorId: childId,
		role: "system",
		contentJson: [{ type: "compact", status: "compacted", summary }],
		contextCharsJson: { segments: [] },
		contentText: "[工作流会话上下文摘要]",
		createdAt: new Date().toISOString(),
	});
	tx.insert(refs)
		.values({
			id: generateId(),
			narratorId: childId,
			messageId: id,
			seq: claimNextRefSeq(tx, childId),
			isCompact: 1,
		})
		.run();
}

export function inheritWorkflowHistory(
	tx: NarratorCreationTransaction,
	source: Source,
	childId: string,
	actorId: string,
	mode: "full" | "compressed",
	summary: string | null,
): void {
	assertCommunicationAccessTx(tx, source.id, currentCommunicationPrincipalTx(tx, actorId), "write");
	const latest = tx
		.select({ version: narrators.messageVersion })
		.from(narrators)
		.where(eq(narrators.id, source.id))
		.get();
	if (latest?.version !== source.messageVersion) {
		throw new AppError("Source conversation changed; refresh and retry", 409, "WORKFLOW_CONFLICT");
	}
	if (mode === "compressed") {
		if (!summary) throw new AppError("No context summary was generated", 409, "WORKFLOW_CONFLICT");
		attachWorkflowSummary(tx, childId, summary);
		return;
	}
	const pending = tx
		.select({ id: narratorMessages.id })
		.from(narratorMessages)
		.where(eq(narratorMessages.compactPending, 1));
	const selected = tx
		.select({
			messageId: refs.messageId,
			seq: refs.seq,
			isCompact: refs.isCompact,
			segmentCompactId: refs.segmentCompactId,
		})
		.from(refs)
		.where(and(eq(refs.narratorId, source.id), notInArray(refs.messageId, pending)))
		.orderBy(desc(refs.seq))
		.limit(MAX_SHARED_REFS + 1)
		.all();
	if (selected.length > MAX_SHARED_REFS) {
		throw new AppError(
			"The source history is too large to inherit in full; choose a summary",
			409,
			"WORKFLOW_HISTORY_LIMIT",
		);
	}
	for (let offset = 0; offset < selected.length; offset += 64) {
		tx.insert(refs)
			.values(
				selected.slice(offset, offset + 64).map((row) => ({
					...row,
					id: generateId(),
					narratorId: childId,
				})),
			)
			.run();
	}
	if (selected.length) {
		snapshotMutableForkMessagesTx(tx, childId, []);
		initializeRefSeqFloor(tx, childId);
	}
	if (source.contextSummary && !selected.some((ref) => ref.isCompact === 1)) {
		tx.update(narrators)
			.set({ contextSummary: source.contextSummary })
			.where(eq(narrators.id, childId))
			.run();
	}
}
