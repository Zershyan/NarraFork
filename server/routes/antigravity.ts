import { isAbsolute } from "node:path";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { agyAccounts } from "../lib/agent/agy/agy-accounts";
import {
	cancelAgyLogin,
	getAgyLogin,
	openAgyLogin,
	submitAgyLogin,
} from "../lib/agent/agy/agy-login";
import { invalidateAgyModelCache, peekAgyProbe } from "../lib/agent/agy/agy-models";
import { getAgySessionManager } from "../lib/agent/agy/agy-session-manager";
import { saveSettings, settings } from "../lib/settings";
import { settingsUpdateLock } from "../lib/settings/write-lock";
import { requireAdmin, requireSessionAuth } from "../middleware/auth";

const configSchema = z
	.object({
		disabled: z.boolean().optional(),
		executablePath: z
			.string()
			.trim()
			.max(1024)
			.refine((path) => !path || isAbsolute(path))
			.optional(),
		defaultModel: z.string().trim().max(160).optional(),
		defaultThoughtLevel: z.enum(["low", "medium", "high", "xhigh"]).nullable().optional(),
		reflectionModel: z
			.string()
			.trim()
			.max(200)
			.refine(
				(model) => !model || (/^[^:]+:[^:]+$/.test(model) && !/^(?:antigravity|auto):/.test(model)),
			)
			.optional(),
		autoSwitchAccount: z.boolean().optional(),
	})
	.strict();
const codeSchema = z.object({ code: z.string().min(1).max(4096) }).strict();
const boundedBody = bodyLimit({ maxSize: 8192 });
const manager = () => getAgySessionManager(settings.antigravity);

export const antigravityRoutes = new Hono();
antigravityRoutes.use("*", requireSessionAuth);
antigravityRoutes.use("*", requireAdmin);
antigravityRoutes.use("*", async (c, next) => {
	c.header("Cache-Control", "no-store");
	await next();
});
antigravityRoutes.onError((error, c) =>
	c.json(
		{
			error:
				error instanceof Error && error.message.startsWith("Antigravity")
					? error.message.slice(0, 160)
					: "无法完成此 Antigravity 操作，请检查当前状态",
		},
		400,
	),
);

antigravityRoutes.get("/", async (c) => {
	const runtime = manager();
	const executable = runtime.resolveExecutable();
	return c.json({
		installed: Boolean(executable),
		windowsAccounts: process.platform === "win32",
		config: settings.antigravity ?? {},
		probe: peekAgyProbe(executable),
		...(await agyAccounts.state()),
		unknownTools: runtime.listUnknownTools(),
	});
});
antigravityRoutes.patch("/", boundedBody, async (c) => {
	const result = configSchema.safeParse(await c.req.json());
	if (!result.success) return c.json({ error: "Antigravity 设置格式无效" }, 400);
	return settingsUpdateLock.acquire("settings", async () => {
		const next = {
			...settings.antigravity,
			...result.data,
			defaultThoughtLevel:
				result.data.defaultThoughtLevel === null
					? undefined
					: (result.data.defaultThoughtLevel ?? settings.antigravity?.defaultThoughtLevel),
		};
		saveSettings({ ...structuredClone(settings), antigravity: next });
		invalidateAgyModelCache();
		return c.json({ config: next });
	});
});
antigravityRoutes.post("/models/refresh", async (c) =>
	c.json(await manager().probe(c.req.raw.signal, true)),
);
antigravityRoutes.post("/login", (c) => c.json(openAgyLogin(c.get("user").sub, manager())));
antigravityRoutes.get("/login/:id", (c) =>
	c.json(getAgyLogin(c.get("user").sub, c.req.param("id"))),
);
antigravityRoutes.post("/login/:id/submit", boundedBody, async (c) => {
	const input = codeSchema.safeParse(await c.req.json());
	if (!input.success) return c.json({ error: "请输入有效的授权码或回调地址" }, 400);
	return c.json(await submitAgyLogin(c.get("user").sub, c.req.param("id"), input.data.code));
});
antigravityRoutes.delete("/login/:id", (c) =>
	c.json(cancelAgyLogin(c.get("user").sub, c.req.param("id"))),
);
antigravityRoutes.post("/accounts/capture", async (c) => {
	const account = await manager().changeAccount(
		() => agyAccounts.captureCurrent(),
		c.req.raw.signal,
	);
	return c.json({ account });
});
antigravityRoutes.post("/accounts/:id/switch", async (c) => {
	await manager().changeAccount(() => agyAccounts.switchTo(c.req.param("id")), c.req.raw.signal);
	return c.json({ ok: true });
});
antigravityRoutes.delete("/accounts/:id", async (c) => {
	await manager().changeAccount(() => agyAccounts.remove(c.req.param("id")), c.req.raw.signal);
	return c.json({ ok: true });
});
