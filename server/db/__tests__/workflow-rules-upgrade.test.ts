import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { gitPushEvidence, isObservableGitPush } from "../../lib/git-push-proof";

const migration = new URL("../../../drizzle/0280_fast_jean_grey.sql", import.meta.url);

test("工作流迁移包含规则、检查和已排队投递的外键", async () => {
	using db = new Database(":memory:");
	db.exec(`
		PRAGMA foreign_keys=ON;
		CREATE TABLE users (id text PRIMARY KEY);
		CREATE TABLE narrators (id text PRIMARY KEY);
		CREATE TABLE narrator_messages (id text PRIMARY KEY);
	`);
	db.exec(await Bun.file(migration).text());
	const columns = (table: string) =>
		db.query(`PRAGMA table_info(${table})`).all().map((row) => (row as { name: string }).name);
	expect(columns("workflow_edges")).toContain("send_rule");
	expect(columns("workflow_members")).toContain("duties");
	expect(columns("workflow_checks")).toEqual(
		expect.arrayContaining(["source_message_id", "event"]),
	);
	expect(db.query("PRAGMA foreign_key_list(workflow_checks)").all()).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				table: "narrator_messages",
				from: "source_message_id",
				on_delete: "CASCADE",
			}),
		]),
	);
	expect(db.query("PRAGMA foreign_key_list(workflow_deliveries)").all()).toEqual([
		expect.objectContaining({ table: "workflow_checks", from: "check_id", on_delete: "CASCADE" }),
	]);
	expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
});

test("推送证据只使用真实更新的分支，不接受试跑、脚本或远端回显", () => {
	expect(isObservableGitPush("git push -u origin topic")).toBe(true);
	for (const cmd of [
		"git push --dry-run origin topic",
		"git push -n",
		"git push && true",
		"git push $(get_remote)",
		"bash push.sh",
	])
		expect(isObservableGitPush(cmd)).toBe(false);
	expect(
		gitPushEvidence("To example\n \trefs/heads/topic:refs/heads/review\taaaabbbb..12345678\nDone"),
	).toBe("topic → review (12345678)");
	expect(gitPushEvidence("To example\n * [new branch]      topic -> topic")).toBe("topic → topic");
	expect(
		gitPushEvidence(
			"=\trefs/heads/topic:refs/heads/topic\t[up to date]\nremote: * [new branch] a -> b",
		),
	).toBeUndefined();
});
