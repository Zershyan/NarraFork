import { and, desc, eq, notInArray, sql } from "drizzle-orm";
import { narratorMessages, narrators, narratorMessageRefs as refs } from "../db/schema";
import { measureMessageCharacters, measureSummaryCharacters } from "../lib/context-characters";
import { AppError } from "../lib/errors";
import { generateId } from "../lib/id";
import { newEnvelopeColumns } from "./narrator-block-sync";
import { insertEnvelope } from "./narrator-body-writes";
import { type NarratorRecord, writeNarratorContextBlobsSync } from "./narrator-context-blobs";
import {
	assertCommunicationAccessTx,
	currentCommunicationPrincipalTx,
} from "./narrator-communication/access";
import { snapshotMutableForkMessagesTx } from "./narrator-persistence";
import { claimNextRefSeq, initializeRefSeqFloor } from "./narrator-refs/seq-store";
import type { NarratorCreationTransaction } from "./narrator-service";

const MAX_SHARED_REFS = 500;

type Source = Pick<NarratorRecord, "id" | "messageVersion" | "contextSummary">;

export function attachWorkflowSummary(
	tx: NarratorCreationTransaction,
	childId: string,
	summary: string,
) {
	const id = generateId();
	const createdAt = new Date().toISOString();
	const blocks = [{ type: "compact", status: "compacted", summary }];
	insertEnvelope(tx, {
		...newEnvelopeColumns(childId),
		id,
		narratorId: childId,
		role: "system",
		contentJson: blocks,
		contextCharsJson: measureMessageCharacters("system", blocks),
		contentText: "[工作流会话上下文摘要]",
		createdAt,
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
	writeNarratorContextBlobsSync(tx, childId, { contextSummary: summary });
	return tx
		.update(narrators)
		.set({
			contextSummaryChars: measureSummaryCharacters(summary),
			messageVersion: sql`${narrators.messageVersion} + 1`,
			updatedAt: createdAt,
		})
		.where(eq(narrators.id, childId))
		.returning({ version: narrators.messageVersion })
		.get().version;
}

export function inheritWorkflowHistory(
	tx: NarratorCreationTransaction,
	source: Source,
	childId: string,
	actorId: string,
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
		writeNarratorContextBlobsSync(tx, childId, { contextSummary: source.contextSummary });
		tx.update(narrators)
			.set({ contextSummaryChars: measureSummaryCharacters(source.contextSummary) })
			.where(eq(narrators.id, childId))
			.run();
	}
}
