import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getNarraforkHome } from "../../narrafork-home";
import { AgyTransportError } from "./acp-transport";
import {
	type AgyKeyringCredential,
	deleteAgyAccountCredential,
	readAgyCredential,
	writeAgyCredential,
} from "./agy-keyring";

export interface AgyAccount {
	id: string;
	email?: string;
	updatedAt: string;
}

export interface AgyAccountIndex {
	accounts: AgyAccount[];
	activeId?: string;
	switchIncomplete?: string;
}

interface AgyAccountStorage {
	load(): Promise<AgyAccountIndex>;
	save(state: AgyAccountIndex): Promise<void>;
	readCredential(accountId?: string): Promise<AgyKeyringCredential | null>;
	writeCredential(credential: AgyKeyringCredential, accountId?: string): Promise<void>;
	deleteCredential(accountId: string): Promise<void>;
}

function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function fields(value: string): { email?: string; refresh?: string; subject?: string } {
	try {
		const data = JSON.parse(value) as Record<string, unknown> | null;
		if (!data || typeof data !== "object" || Array.isArray(data)) return {};
		const str = (...keys: string[]) =>
			keys
				.map((key) => data[key])
				.find((value): value is string => typeof value === "string" && Boolean(value));
		const email = str("email", "user_email", "userEmail", "account");
		const refresh = str("refresh_token", "refreshToken");
		const token = str("id_token", "idToken")?.split(".")[1];
		if (token && token.length <= 8192) {
			try {
				const claim = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as {
					sub?: unknown;
					email?: unknown;
				} | null;
				if (typeof claim?.sub === "string" && claim.sub)
					return {
						subject: claim.sub,
						refresh,
						email: email ?? (typeof claim.email === "string" ? claim.email : undefined),
					};
			} catch {
				/* 缺少可解析的身份声明时使用其他字段。 */
			}
		}
		return { email, refresh };
	} catch {
		return {};
	}
}

export function identifyCredential(value: string): { id: string; email?: string } | null {
	const { email, refresh, subject } = fields(value);
	const key = subject
		? `sub:${subject}`
		: email
			? `email:${email.toLowerCase()}`
			: refresh
				? `refresh:${refresh}`
				: null;
	return key ? { id: digest(key), email: email?.slice(0, 320) } : null;
}

function backupIdentity(value: string): Pick<AgyAccount, "id" | "email"> {
	return identifyCredential(value) ?? { id: `unknown-${digest(value)}` };
}

function matchesCredential(
	current: AgyKeyringCredential | null,
	expected: AgyKeyringCredential,
): boolean {
	if (!current?.value) return false;
	const refresh = fields(expected.value).refresh;
	return refresh ? fields(current.value).refresh === refresh : current.value === expected.value;
}

function indexDirectory(): string {
	return join(getNarraforkHome(), "antigravity");
}

const MAX_ACCOUNTS = 64;
const diskStore: AgyAccountStorage = {
	async load() {
		try {
			const value = JSON.parse(
				await readFile(join(indexDirectory(), "accounts-index.json"), "utf8"),
			) as AgyAccountIndex | null;
			if (!value || !Array.isArray(value.accounts) || value.accounts.length > MAX_ACCOUNTS) {
				throw new Error("Antigravity 账号索引无效");
			}
			return {
				accounts: value.accounts.map(({ id, email, updatedAt }) => ({ id, email, updatedAt })),
				activeId: value.activeId,
				switchIncomplete: value.switchIncomplete,
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return { accounts: [] };
			throw error;
		}
	},
	async save(state) {
		const root = indexDirectory();
		await mkdir(root, { recursive: true });
		const file = join(root, "accounts-index.json");
		const temporary = `${file}.${randomUUID()}.tmp`;
		try {
			await writeFile(temporary, JSON.stringify(state), { flag: "wx", mode: 0o600 });
			await rename(temporary, file);
		} finally {
			await rm(temporary, { force: true });
		}
	},
	readCredential: readAgyCredential,
	writeCredential: writeAgyCredential,
	deleteCredential: deleteAgyAccountCredential,
};

export class AgyAccounts {
	constructor(private readonly store: AgyAccountStorage = diskStore) {}

	state(): Promise<AgyAccountIndex> {
		return this.store.load();
	}

	async currentFingerprint(): Promise<string | undefined> {
		const value = (await this.store.readCredential())?.value;
		return value ? digest(value) : undefined;
	}

	async captureCurrent(): Promise<AgyAccount | null> {
		const current = await this.store.readCredential();
		if (!current?.value) return null;
		return this.capture(await this.store.load(), current);
	}

	private async capture(
		index: AgyAccountIndex,
		credential: AgyKeyringCredential,
	): Promise<AgyAccount> {
		const identity = backupIdentity(credential.value);
		const existing = index.accounts.find((account) => account.id === identity.id);
		if (!existing && index.accounts.length >= MAX_ACCOUNTS)
			throw new Error("Antigravity 已保存账号数量超限");
		const account = {
			...identity,
			email: identity.email ?? existing?.email,
			updatedAt: new Date().toISOString(),
		};
		await this.store.writeCredential(credential, account.id);
		index.accounts = [...index.accounts.filter((entry) => entry.id !== account.id), account];
		index.activeId = account.id;
		await this.store.save(index);
		return account;
	}

	async switchTo(id: string): Promise<void> {
		const index = await this.store.load();
		if (!index.accounts.some((account) => account.id === id))
			throw new Error("未找到此 Antigravity 账号");
		const current = await this.store.readCredential();
		if (current?.value) await this.capture(index, current);
		const target = await this.store.readCredential(id);
		if (!target?.value || backupIdentity(target.value).id !== id)
			throw new Error("目标账号没有可核验的凭据副本");
		if (!matchesCredential(current, target)) {
			index.switchIncomplete = id;
			await this.store.save(index);
			const latest = await this.store.readCredential();
			if (latest?.value !== current?.value) {
				if (latest?.value) await this.capture(index, latest);
				throw new Error("Antigravity 当前凭据正在变化，未覆盖钥匙串");
			}
			await this.store.writeCredential(target);
			let verified = false;
			for (let i = 0; i < 2 && !verified; i++)
				verified = matchesCredential(await this.store.readCredential(), target);
			if (!verified) throw new Error("换号后未能核验 Antigravity 账号，未重复覆盖钥匙串");
		}
		index.activeId = id;
		delete index.switchIncomplete;
		await this.store.save(index);
	}

	async remove(id: string): Promise<void> {
		const index = await this.store.load();
		if (!index.accounts.some((account) => account.id === id)) return;
		await this.store.deleteCredential(id);
		index.accounts = index.accounts.filter((account) => account.id !== id);
		if (index.activeId === id) delete index.activeId;
		if (index.switchIncomplete === id) delete index.switchIncomplete;
		await this.store.save(index);
	}
}

export const agyAccounts = new AgyAccounts();

export function isQuotaExhaustedError(error: unknown): boolean {
	const message = typeof error === "string" ? error : error instanceof Error ? error.message : "";
	const data =
		error instanceof AgyTransportError
			? (error.data as { reason?: unknown } | undefined)
			: undefined;
	return (
		data?.reason === "QUOTA_EXCEEDED" ||
		data?.reason === "QUOTA_EXHAUSTED" ||
		/\bquota\b.{0,120}\b(?:exhausted|exceeded|depleted|reached)\b|\b(?:exhausted|exceeded|used up|reached)\b.{0,120}\bquota\b|配额(?:已)?(?:耗尽|用完|超出)/i.test(
			message,
		)
	);
}
