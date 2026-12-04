/**
 * 工具名映射、ACP 选项解析与权限判定的单元测试。
 *
 * 覆盖实现约定中最容易回归的点：`agy` 字段名必须翻成 NF 字段名（否则用户的
 * 自定义危险规则永远命中不了），以及拿不到 optionId 时必须退化为拒绝。
 */

import { describe, expect, test } from "bun:test";
import type { AcpRequestPermissionParams } from "../agy/acp-protocol";
import type { AgyPermissionReceipt } from "../agy/agy-event-source";
import { agyPermissionResolver } from "../agy/agy-permission-runtime";
import { detectAgySearchCommand, mapAgyTool } from "../agy/tool-mapping";

describe("mapAgyTool", () => {
	test("run_command 转成 Bash，命令文本落在 command", () => {
		const mapped = mapAgyTool("run_command", {
			CommandLine: "Get-ChildItem",
			WaitMsBeforeAsync: 5000,
		});
		expect(mapped.recognized).toBe(true);
		expect(mapped.nfToolName).toBe("Bash");
		expect(mapped.input.command).toBe("Get-ChildItem");
	});

	test("read_file 转成 Read，路径落在 file_path", () => {
		const mapped = mapAgyTool("read_file", { Path: "D:\\a.txt", StartLine: 1, EndLine: 5 });
		expect(mapped.nfToolName).toBe("Read");
		expect(mapped.input.file_path).toBe("D:\\a.txt");
	});

	test("write_file 转成 Write，content 保留", () => {
		const mapped = mapAgyTool("write_file", { Path: "D:\\b.txt", Content: "hi", Overwrite: true });
		expect(mapped.nfToolName).toBe("Write");
		expect(mapped.input).toMatchObject({ file_path: "D:\\b.txt", content: "hi" });
	});

	test("edit_file 转成 Edit，Target/Replacement 映射成 old/new", () => {
		const mapped = mapAgyTool("edit_file", {
			Path: "D:\\c.txt",
			Target: "old",
			Replacement: "new",
		});
		expect(mapped.nfToolName).toBe("Edit");
		expect(mapped.input).toMatchObject({ old_string: "old", new_string: "new" });
	});

	test("未知工具保持原名并标记未识别", () => {
		const mapped = mapAgyTool("some_future_tool", { whatever: 1 });
		expect(mapped.recognized).toBe(false);
		expect(mapped.nfToolName).toBe("some_future_tool");
	});
});

describe("detectAgySearchCommand", () => {
	test("识别 rg 与 git grep 为 Grep", () => {
		expect(detectAgySearchCommand('rg -n -F "foo"')).toBe("Grep");
		expect(detectAgySearchCommand("git grep -n -F --untracked foo")).toBe("Grep");
	});

	test("识别列文件为 Glob", () => {
		expect(detectAgySearchCommand("Get-ChildItem -Path docs")).toBe("Glob");
		expect(detectAgySearchCommand("rg --files")).toBe("Glob");
	});

	test("不把引用搜索工具的普通命令误判", () => {
		expect(detectAgySearchCommand('echo "rg -n"')).toBeNull();
	});
});

function permissionParams(
	name: string,
	rawInput: Record<string, unknown>,
	options: AcpRequestPermissionParams["options"] = [
		{ optionId: "allow", kind: "allow_once" },
		{ optionId: "deny", kind: "reject_once" },
	],
): AcpRequestPermissionParams {
	return {
		sessionId: "s1",
		toolCall: { toolCallId: "call_1", name, status: "pending", rawInput },
		options,
	};
}

function receipt(params: AcpRequestPermissionParams): AgyPermissionReceipt {
	return {
		toolUseId: "persisted-use",
		binding: { toolCallId: "persisted-row", attempt: 1 },
		signal: new AbortController().signal,
		input: mapAgyTool(params.toolCall.name ?? "", params.toolCall.rawInput ?? {}).input,
	};
}

describe("agyPermissionResolver", () => {
	test("命令以 PowerShell、精确回执和附加搜索规则进入权限管线", async () => {
		const params = permissionParams("run_command", { CommandLine: "rg -n -F foo" });
		const binding = receipt(params);
		const verdict = await agyPermissionResolver({
			params,
			receipt: binding,
			platform: "win32",
			resolve: async (subject) => {
				expect(subject).toMatchObject({
					toolName: "Bash",
					shellType: "powershell",
					searchToolName: "Grep",
					binding: binding.binding,
				});
				return { allow: true };
			},
		});
		expect(verdict.allow).toBe(true);
	});

	test("正常文件调用没有 shell 语义，拒绝原因保留给工具卡", async () => {
		const params = permissionParams("read_file", { Path: "a.txt" });
		const verdict = await agyPermissionResolver({
			params,
			receipt: receipt(params),
			resolve: async (subject) => {
				expect(subject.shellType).toBeUndefined();
				return { allow: false, message: "未获授权" };
			},
		});
		expect(verdict).toEqual({ allow: false, reason: "未获授权" });
	});

	test("无法映射的操作和缺少参数的已知工具不交给放行器", async () => {
		for (const params of [
			permissionParams("future_tool", { Path: "a.txt" }),
			permissionParams("edit_file", { Path: "a.txt" }),
		]) {
			let called = false;
			expect(
				(
					await agyPermissionResolver({
						params,
						receipt: receipt(params),
						resolve: async () => {
							called = true;
							return { allow: true };
						},
					})
				).allow,
			).toBe(false);
			expect(called).toBe(false);
		}
	});

	test("判定抛错、已取消、未确认 shell 均不放行", async () => {
		const params = permissionParams("read_file", { Path: "a.txt" });
		expect(
			(
				await agyPermissionResolver({
					params,
					receipt: receipt(params),
					resolve: async () => {
						throw new Error("审批失败");
					},
				})
			).allow,
		).toBe(false);
		expect(
			(
				await agyPermissionResolver({
					params,
					receipt: { ...receipt(params), signal: AbortSignal.abort() },
					resolve: async () => ({ allow: true }),
				})
			).cancelled,
		).toBe(true);
		const command = permissionParams("run_command", { CommandLine: "rg --files" });
		expect(
			(
				await agyPermissionResolver({
					params: command,
					receipt: receipt(command),
					platform: "linux",
					resolve: async () => ({ allow: true }),
				})
			).allow,
		).toBe(false);
	});
});
