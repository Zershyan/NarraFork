/**
 * `agy` 可执行文件的定位与安装状态判定。
 *
 * `agy` 自更新、不随 NF 打包（见设计文档 §2.1），因此这里只做「找到它」，
 * 不负责下载。调用方拿到路径后再决定提示安装还是直接启动。
 */

import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

const EXECUTABLE = process.platform === "win32" ? "agy.exe" : "agy";

/** 候选路径按可信度排序：显式配置 > 官方默认安装位 > PATH。 */
function candidatePaths(configured?: string): string[] {
	if (configured?.trim()) return [configured.trim()];
	const paths = [join(homedir(), ".local", "bin", EXECUTABLE)];
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (dir) paths.push(join(dir, EXECUTABLE));
	}
	return paths;
}

/**
 * 解析出可用的 `agy` 绝对路径。
 *
 * 显式路径错误时不回落，避免启动管理员未选中的可执行文件。
 */
export function resolveAgyExecutable(configured?: string): string | null {
	for (const candidate of candidatePaths(configured)) {
		if (!isAbsolute(candidate)) continue;
		try {
			if (!statSync(candidate).isFile()) continue;
			if (process.platform !== "win32") accessSync(candidate, constants.X_OK);
			else if (!candidate.toLowerCase().endsWith(".exe")) continue;
			return candidate;
		} catch {
			/* 继续检查下一个受信候选路径。 */
		}
	}
	return null;
}

/** 官方分发清单地址；随平台变化，供「一键安装」按钮使用。 */
export function agyManifestUrl(): string {
	const platform =
		process.platform === "darwin"
			? "cli_darwin_arm64"
			: process.platform === "win32"
				? "cli_windows_x64"
				: process.arch === "arm64"
					? "cli_linux_arm64"
					: "cli_linux_x64";
	return `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${platform}.json`;
}
