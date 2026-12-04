/**
 * 系统钥匙串读写（Windows Credential Manager）。
 *
 * `agy` 用 `github.com/zalando/go-keyring`，其 Windows 实现把 service 和 username
 * 拼成 `service:username` 作为凭据目标名；实测条目是 `gemini:antigravity`
 * （设计文档 §7.1）。这两个值在 `agy` 内硬编码，没有环境变量能指向别的条目。
 *
 * 因此多账号 = 把目标账号的整份凭据写进这一个条目，再重启 `agy` 进程
 * （凭据在进程启动时读取，设计文档 §7.4）。
 *
 * `cmdkey` 只能列不能读，所以这里通过 PowerShell 调用 Win32
 * `CredReadW` / `CredWriteW` / `CredDeleteW`。
 */

/** `agy` 使用的钥匙串目标名。 */
export const AGY_KEYRING_TARGET = "gemini:antigravity";

/** 读取到的凭据。 */
export interface AgyKeyringCredential {
	/** 原始 UTF-8 JSON 文本。 */
	value: string;
	/** 钥匙串条目里的用户名（实测为 `antigravity`）。 */
	userName: string;
}

/**
 * Credential Manager 的值上限。
 *
 * `CRED_MAX_CREDENTIAL_BLOB_SIZE` 的通用凭据上限是 2560 字节；超出时 `CredWriteW`
 * 直接失败。写入前必须显式检查，否则错误会在系统调用里变成一个难懂的错误码。
 */
const MAX_BLOB_BYTES = 2560;

/** 固定的 Win32 适配脚本，调用时只通过 stdin 传递数据。 */
const PS_TYPE_NAME = "NarraForkAgyCredential";

const PS_TYPE_SOURCE = String.raw`
using System;
using System.Runtime.InteropServices;
using System.Text;
public class NarraForkAgyCredential {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob;
    public int Persist; public int AttributeCount; public IntPtr Attributes;
    public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true, ExactSpelling=true)]
  static extern bool CredReadW(string target, int type, int flags, out IntPtr cred);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true, ExactSpelling=true)]
  static extern bool CredWriteW(ref CREDENTIAL cred, int flags);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true, ExactSpelling=true)]
  static extern bool CredDeleteW(string target, int type, int flags);
  [DllImport("advapi32.dll")]
  static extern void CredFree(IntPtr cred);

  // 输出 base64，避免 JSON/管道对控制字符与编码的破坏。
  public static string Read(string target) {
    IntPtr p;
    if (!CredReadW(target, 1, 0, out p)) return "E" + Marshal.GetLastWin32Error();
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      byte[] b = new byte[c.CredentialBlobSize];
      if (c.CredentialBlobSize > 0) Marshal.Copy(c.CredentialBlob, b, 0, c.CredentialBlobSize);
      return "O" + c.UserName + "\u0001" + Convert.ToBase64String(b);
    } finally { CredFree(p); }
  }

  public static string Write(string target, string userName, string value) {
    byte[] blob = Encoding.UTF8.GetBytes(value);
    IntPtr buffer = Marshal.AllocHGlobal(blob.Length);
    try {
      Marshal.Copy(blob, 0, buffer, blob.Length);
      CREDENTIAL c = new CREDENTIAL();
      c.Type = 1; c.TargetName = target; c.UserName = userName;
      c.CredentialBlob = buffer; c.CredentialBlobSize = blob.Length;
      c.Persist = 2; // CRED_PERSIST_LOCAL_MACHINE
      if (!CredWriteW(ref c, 0)) return "E" + Marshal.GetLastWin32Error();
      return "O";
    } finally { Marshal.FreeHGlobal(buffer); }
  }

  public static string Delete(string target) {
    if (CredDeleteW(target, 1, 0)) return "O";
    int code = Marshal.GetLastWin32Error();
    if (code == 1168) return "O"; // ERROR_NOT_FOUND：本来就不存在
    return "E" + code;
  }
}
`;

const KEYRING_TIMEOUT_MS = 5_000;

function credentialTarget(accountId?: string): string {
	if (accountId === undefined) return AGY_KEYRING_TARGET;
	if (!/^[a-z0-9-]{1,80}$/.test(accountId)) throw new Error("无效的 Antigravity 账号标识");
	return `NarraFork:antigravity:${accountId}`;
}

async function runKeyring(action: "Read" | "Write" | "Delete", lines: string[]): Promise<string> {
	if (process.platform !== "win32") throw new Error("Antigravity 账号钥匙串仅支持 Windows");
	const script = [
		"$ErrorActionPreference = 'Stop'",
		"Add-Type -TypeDefinition @'",
		PS_TYPE_SOURCE,
		"'@ -Language CSharp",
		"$target = [Console]::ReadLine()",
		action === "Write"
			? `[${PS_TYPE_NAME}]::Write($target, 'antigravity', [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine())))`
			: `[${PS_TYPE_NAME}]::${action}($target)`,
	].join("\n");
	const proc = Bun.spawn(["powershell", "-NoProfile", "-NonInteractive", "-Command", script], {
		stdin: new Blob([`${lines.join("\n")}\n`]),
		stdout: "pipe",
		stderr: "ignore",
		windowsHide: true,
	});
	const timeout = setTimeout(() => {
		try {
			proc.kill();
		} catch {
			/* 进程已经退出。 */
		}
	}, KEYRING_TIMEOUT_MS);
	const reader = proc.stdout.getReader();
	try {
		const decoder = new TextDecoder();
		let output = "";
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			output += decoder.decode(value, { stream: true });
			if (output.length > 8192) throw new Error("Antigravity 钥匙串响应超限");
		}
		if ((await proc.exited) !== 0) throw new Error("调用 Windows 钥匙串失败");
		return output.trim();
	} finally {
		clearTimeout(timeout);
		reader.releaseLock();
		if (proc.exitCode === null) {
			try {
				proc.kill();
			} catch {
				/* 进程已经退出。 */
			}
		}
	}
}

export async function readAgyCredential(accountId?: string): Promise<AgyKeyringCredential | null> {
	const result = await runKeyring("Read", [credentialTarget(accountId)]);
	if (result === "E1168") return null;
	const [userName, value, extra] = result.slice(1).split("\u0001");
	if (
		!result.startsWith("O") ||
		extra !== undefined ||
		!value ||
		!/^[A-Za-z0-9+/=]+$/.test(value)
	) {
		throw new Error("无法读取 Antigravity 钥匙串条目");
	}
	return {
		userName: userName || "antigravity",
		value: Buffer.from(value, "base64").toString("utf8"),
	};
}

export async function writeAgyCredential(
	credential: AgyKeyringCredential,
	accountId?: string,
): Promise<void> {
	const bytes = Buffer.from(credential.value, "utf8");
	if (!bytes.length || bytes.length > MAX_BLOB_BYTES) throw new Error("Antigravity 凭据长度无效");
	if (
		(await runKeyring("Write", [credentialTarget(accountId), bytes.toString("base64")])) !== "O"
	) {
		throw new Error("无法更新 Antigravity 钥匙串条目");
	}
}

export async function deleteAgyAccountCredential(accountId: string): Promise<void> {
	if (!accountId || (await runKeyring("Delete", [credentialTarget(accountId)])) !== "O") {
		throw new Error("无法删除 NF 保存的 Antigravity 账号");
	}
}
