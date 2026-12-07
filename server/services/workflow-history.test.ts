import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { narratorMessageRefs, users } from "../db/schema";
import { generateId } from "../lib/id";
import { narratorService } from "./narrator-service";
import { inheritWorkflowHistory } from "./workflow-history";

test("完整继承复用历史引用并为子会话的新消息保留独立序号", async () => {
	const userId = generateId();
	db.insert(users)
		.values({
			id: userId,
			username: userId,
			passwordHash: "unused",
			role: "user",
			createdAt: new Date().toISOString(),
		})
		.run();
	const source = await narratorService.create({ ownerUserId: userId });
	await narratorService.persistUserMessage(source.id, "上游消息", [
		{ type: "text", text: "上游消息" },
	]);
	const snapshot = await narratorService.getById(source.id);
	const target = await narratorService.create(
		{ ownerUserId: userId },
		{
			inTransaction: (tx, child) =>
				inheritWorkflowHistory(tx, snapshot, child.id, userId, "full", null),
		},
	);
	await narratorService.persistUserMessage(target.id, "新会话消息", [
		{ type: "text", text: "新会话消息" },
	]);
	const refs = (id: string) =>
		db
			.select({ seq: narratorMessageRefs.seq, messageId: narratorMessageRefs.messageId })
			.from(narratorMessageRefs)
			.where(eq(narratorMessageRefs.narratorId, id))
			.orderBy(narratorMessageRefs.seq)
			.all();
	const from = refs(source.id);
	const to = refs(target.id);
	expect(from).toHaveLength(1);
	expect(to).toHaveLength(2);
	expect(to[0]).toEqual(from[0]);
	expect(to[1].seq).toBeGreaterThan(to[0].seq);
});
