import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { gitPushEvidence, isObservableGitPush } from "../../lib/git-push-proof";

const migration = new URL(
	"../../../drizzle/0274_workflow_rules_and_navigation.sql",
	import.meta.url,
);

test("旧工作流升级保留规则、检查和已排队投递的外键", async () => {
	using db = new Database(":memory:");
	db.exec(`
		PRAGMA foreign_keys=ON;
		CREATE TABLE users (id text PRIMARY KEY);
		CREATE TABLE narrators (id text PRIMARY KEY);
		CREATE TABLE narrator_messages (id text PRIMARY KEY);
		CREATE TABLE workflows (root_id text PRIMARY KEY);
		CREATE TABLE workflow_members (narrator_id text PRIMARY KEY);
		CREATE TABLE workflow_edges (id text PRIMARY KEY, prompt text NOT NULL);
		CREATE TABLE workflow_checks (
			id text PRIMARY KEY REFERENCES narrator_messages(id) ON DELETE CASCADE,
			root_id text, narrator_id text, actor_id text, locale text, input text, output text,
			chain_json text, status text, sent integer, error text, created_at text
		);
		CREATE TABLE workflow_deliveries (check_id text REFERENCES workflow_checks(id) ON DELETE CASCADE, state text);
		INSERT INTO narrator_messages VALUES ('reply');
		INSERT INTO workflows VALUES ('root');
		INSERT INTO workflow_members VALUES ('root');
		INSERT INTO workflow_edges VALUES ('edge', '旧规则');
		INSERT INTO workflow_checks VALUES ('reply', 'root', 'root', 'actor', 'zh-CN', '', '', NULL, 'sent', 1, NULL, '2026-01-01');
		INSERT INTO workflow_deliveries VALUES ('reply', 'queued');
	`);
	db.exec(await Bun.file(migration).text());
	expect(db.query("SELECT prompt, send_rule FROM workflow_edges").get()).toEqual({
		prompt: "旧规则",
		send_rule: null,
	});
	expect(db.query("SELECT check_id, state FROM workflow_deliveries").get()).toEqual({
		check_id: "reply",
		state: "queued",
	});
	expect(db.query("SELECT id, source_message_id, event FROM workflow_checks").get()).toEqual({
		id: "reply",
		source_message_id: null,
		event: null,
	});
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
