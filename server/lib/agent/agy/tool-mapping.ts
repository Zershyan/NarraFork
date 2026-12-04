/**
 * `agy` 工具名 → NF 工具名的翻译。
 *
 * 用户按 NF 工具名写自定义危险规则正则（如 `^git push$`），而 `agy` 只认自己的
 * 工具名（`run_command` / `read_file` / `write_file` / `edit_file`，实测 1.5.22）。
 * 因此权限判定前必须翻译，否则规则永远命中不了。
 *
 * 映射不了的（`agy` 以后新增的工具）保持原名并报告给前端，由供应商配置页
 * 用红框列出（设计文档 §6.2）。
 */

/** 一个 `agy` 工具到 NF 语义的映射结果。 */
export interface AgyToolMapping {
	/** 交给 NF 权限管线的工具名。 */
	nfToolName: string;
	/** 交给 NF 权限管线的输入，字段名已按 NF 惯例重写。 */
	input: Record<string, unknown>;
	/** 该工具是否被识别；false 时 `nfToolName` 为原名。 */
	recognized: boolean;
}

/** 已知工具清单，供前端提示「这些已映射」。 */
export const AGY_KNOWN_TOOL_NAMES = [
	"run_command",
	"read_file",
	"write_file",
	"edit_file",
] as const;

type RawInput = Record<string, unknown>;

function str(input: RawInput, ...keys: string[]): string | undefined {
	for (const key of keys) {
		const value = input[key];
		if (typeof value === "string" && value) return value;
	}
	return undefined;
}

/**
 * 翻译一个 `agy` 工具调用。
 *
 * 参数名从 `agy` 的 PascalCase 改写成 NF 的 camelCase，因为 `classifyDanger`
 * 与自定义规则都在 NF 字段名上工作。拷贝而不是改原对象：`rawInput` 还要用于
 * 渲染审批卡片。
 */
export function mapAgyTool(toolName: string, rawInput: RawInput): AgyToolMapping {
	const input = rawInput ?? {};
	switch (toolName) {
		case "run_command": {
			// `agy` 的 run_command 执行 PowerShell，不是 bash；shellType 由调用方决定。
			const command = str(input, "CommandLine", "command") ?? "";
			const workdir = str(input, "Cwd", "WorkingDirectory", "workdir");
			return {
				nfToolName: "Bash",
				recognized: true,
				input: { command, ...(workdir ? { workdir } : {}) },
			};
		}
		case "read_file": {
			const filePath = str(input, "Path", "path") ?? "";
			return {
				nfToolName: "Read",
				recognized: true,
				input: {
					file_path: filePath,
					...(typeof input.StartLine === "number" ? { offset: input.StartLine } : {}),
					...(typeof input.StartLine === "number" && typeof input.EndLine === "number"
						? { limit: input.EndLine - input.StartLine + 1 }
						: {}),
				},
			};
		}
		case "write_file": {
			const filePath = str(input, "Path", "path") ?? "";
			return {
				nfToolName: "Write",
				recognized: true,
				input: {
					file_path: filePath,
					content: typeof input.Content === "string" ? input.Content : input.content,
				},
			};
		}
		case "edit_file": {
			const filePath = str(input, "Path", "path") ?? "";
			return {
				nfToolName: "Edit",
				recognized: true,
				input: {
					file_path: filePath,
					old_string: str(input, "Target", "target"),
					new_string: typeof input.Replacement === "string" ? input.Replacement : input.replacement,
				},
			};
		}
		default:
			// 未知工具保持原名：让内置判定按其 kind 兜底，同时前端据 recognized 报警。
			return { nfToolName: toolName, recognized: false, input };
	}
}

/**
 * 搜索类调用的识别。
 *
 * `agy` 没有专用搜索工具，模型会自己拼 `run_command`（`rg -n -F` / `git grep`）。
 * 用户对 `Grep` / `Glob` 写的规则因此永远命中不了 `run_command`。这里识别出这类
 * 命令，让调用方可以额外用 `Grep` / `Glob` 规则再判一次。
 */
export function detectAgySearchCommand(command: string): "Grep" | "Glob" | null {
	const trimmed = command.trim();
	if (!trimmed) return null;
	// 列文件判断必须排在搜索之前：`rg --files` 也以 rg 开头，但它是列文件不是搜索。
	if (/^(?:rg\s+--files|git\s+ls-files|get-childitem|gci|ls|dir|find)\b/i.test(trimmed))
		return "Glob";
	// 只认命令开头出现的工具名，避免把 `echo "rg -n"` 误判成搜索。
	if (/^(?:rg|ripgrep|git\s+grep|select-string)\b/i.test(trimmed)) return "Grep";
	return null;
}
