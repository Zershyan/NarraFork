/**
 * 账号识别与额度判定测试。
 *
 * 只覆盖纯函数部分——真实的钥匙串读写不在这里验证，避免测试触碰用户凭据。
 */

import { describe, expect, test } from "bun:test";
import {
	AgyAccounts,
	type AgyAccountIndex,
	identifyCredential,
	isQuotaExhaustedError,
} from "../agy/agy-accounts";
import type { AgyKeyringCredential } from "../agy/agy-keyring";

describe("identifyCredential", () => {
	test("按 refresh_token 识别，并带出 email", () => {
		const id = identifyCredential(JSON.stringify({ refresh_token: "rt-abc", email: "a@b.com" }));
		expect(id?.id).toBeTruthy();
		expect(id?.email).toBe("a@b.com");
	});

	test("兼容 camelCase 的 refreshToken", () => {
		const snake = identifyCredential(JSON.stringify({ refresh_token: "same" }));
		const camel = identifyCredential(JSON.stringify({ refreshToken: "same" }));
		expect(camel?.id).toBe(snake?.id as string);
	});

	test("没有 refresh token 时回落到 email", () => {
		const identified = identifyCredential(JSON.stringify({ email: "c@d.com" }));
		expect(identified?.email).toBe("c@d.com");
		expect(identified?.id).toBeTruthy();
	});

	test("不同凭据得到不同 ID", () => {
		const a = identifyCredential(JSON.stringify({ refresh_token: "one" }));
		const b = identifyCredential(JSON.stringify({ refresh_token: "two" }));
		expect(a?.id).not.toBe(b?.id as string);
	});

	test("空对象与非法 JSON 返回 null", () => {
		expect(identifyCredential("{}")).toBeNull();
		expect(identifyCredential("not json")).toBeNull();
	});
});

describe("isQuotaExhaustedError", () => {
	test("识别额度类错误", () => {
		expect(isQuotaExhaustedError("RESOURCE_EXHAUSTED: quota exceeded")).toBe(true);
		expect(isQuotaExhaustedError("429 Too Many Requests")).toBe(false);
		expect(isQuotaExhaustedError("You have hit the rate limit")).toBe(false);
		expect(isQuotaExhaustedError("You have used up your quota")).toBe(true);
	});

	test("普通错误不触发换号", () => {
		expect(isQuotaExhaustedError("Authentication required")).toBe(false);
		expect(isQuotaExhaustedError("network unreachable")).toBe(false);
	});
});

function fixture() {
	const secrets = new Map<string, AgyKeyringCredential>();
	const writes: string[] = [];
	let index: AgyAccountIndex = { accounts: [] };
	let refuseSwitch = false;
	const accounts = new AgyAccounts({
		load: async () => structuredClone(index),
		save: async (snapshot) => {
			index = structuredClone(snapshot);
		},
		readCredential: async (id) => secrets.get(id ?? "current") ?? null,
		writeCredential: async (value, id) => {
			writes.push(id ?? "current");
			if (!refuseSwitch || id) secrets.set(id ?? "current", value);
		},
		deleteCredential: async (id) => {
			secrets.delete(id);
		},
	});
	return {
		accounts,
		secrets,
		writes,
		refuseSwitch: () => {
			refuseSwitch = true;
		},
	};
}

function fakeCredential(value: string): AgyKeyringCredential {
	return { userName: "antigravity", value };
}

test("只把元数据写入索引，未知的当前账号也会在换号前保留", async () => {
	const { accounts, secrets } = fixture();
	const replacement = fakeCredential(
		JSON.stringify({ refresh_token: "fake-replacement", email: "a@example.test" }),
	);
	secrets.set("current", replacement);
	const second = await accounts.captureCurrent();
	if (!second) throw new Error("没有保存第二个账号");
	const unknown = fakeCredential(JSON.stringify({ opaque: "fake-original" }));
	secrets.set("current", unknown);
	await accounts.switchTo(second.id);
	const index = await accounts.state();
	const first = index.accounts.find((account) => account.id.startsWith("unknown-"));
	expect(secrets.get(first?.id ?? "missing")).toEqual(unknown);
	expect(secrets.get("current")).toEqual(replacement);
	expect(JSON.stringify(index)).not.toContain("fake-");
	await accounts.remove(second.id);
	expect(secrets.get("current")).toEqual(replacement);
});

test("换号核验失败不重复覆盖，保留未完成标识", async () => {
	const { accounts, secrets, refuseSwitch, writes } = fixture();
	secrets.set("current", fakeCredential(JSON.stringify({ refresh_token: "one" })));
	const target = await accounts.captureCurrent();
	if (!target) throw new Error("没有保存待切换账号");
	secrets.set("current", fakeCredential(JSON.stringify({ refresh_token: "two" })));
	refuseSwitch();
	await expect(accounts.switchTo(target.id)).rejects.toThrow("未能核验");
	expect(writes.filter((key) => key === "current")).toHaveLength(1);
	expect((await accounts.state()).switchIncomplete).toBe(target.id);
});
