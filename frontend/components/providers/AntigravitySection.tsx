import {
	Alert,
	Badge,
	Button,
	Group,
	PasswordInput,
	Select,
	Stack,
	Switch,
	Text,
	TextInput,
} from "@mantine/core";
import type { AntigravityProbeState } from "@shared/antigravity";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { modelCatalogKeys } from "../../hooks/useModelCatalog";
import { request } from "../../lib/api/client";
import { useConfirmDialog } from "../common/confirm-dialog-context";

type ThoughtLevel = "low" | "medium" | "high" | "xhigh";
interface Config {
	disabled?: boolean;
	executablePath?: string;
	defaultModel?: string;
	defaultThoughtLevel?: ThoughtLevel | null;
	reflectionModel?: string;
	autoSwitchAccount?: boolean;
}
interface Status {
	installed: boolean;
	windowsAccounts: boolean;
	config: Config;
	probe: {
		state: AntigravityProbeState;
		version?: string;
		catalog?: { models: Array<{ id: string; name: string }>; thoughtLevels: string[] };
	};
	accounts: Array<{ id: string; email?: string }>;
	activeId?: string;
	switchIncomplete?: string;
	unknownTools: string[];
}
interface Login {
	id: string;
	state: "starting" | "waiting" | "submitted" | "success" | "failed" | "cancelled";
	authUrl?: string;
	error?: string;
}
const PATH = "/settings/antigravity";
const queryKey = ["admin", "antigravity"] as const;
const pending = (state: Login["state"] | undefined) =>
	!state || state === "starting" || state === "waiting" || state === "submitted";

export function AntigravitySection({
	hiddenModels,
	onToggleHidden,
}: {
	hiddenModels: ReadonlySet<string>;
	onToggleHidden: (value: string) => void;
}) {
	const { t } = useTranslation("settings", { keyPrefix: "antigravity" });
	const confirm = useConfirmDialog();
	const qc = useQueryClient();
	const [draft, setDraft] = useState<Config>({});
	const [flowId, setFlowId] = useState<string>();
	const [code, setCode] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const working = useRef(false);
	const probed = useRef(false);
	const completed = useRef<string | undefined>(undefined);
	const status = useQuery({
		queryKey,
		queryFn: ({ signal }) => request<Status>(PATH, { signal }),
		staleTime: 2000,
	});
	const loginKey = [...queryKey, "login", flowId] as const;
	const login = useQuery({
		queryKey: loginKey,
		queryFn: ({ signal }) => request<Login>(`${PATH}/login/${flowId}`, { signal }),
		enabled: Boolean(flowId),
		refetchInterval: (query) =>
			query.state.error ? false : pending(query.state.data?.state) ? 1000 : false,
		gcTime: 0,
	});
	const data = status.data;
	const activeLogin = Boolean(flowId) && !login.isError && pending(login.data?.state);
	const refresh = async () => {
		await request(`${PATH}/models/refresh`, { method: "POST" });
		await Promise.all([
			qc.invalidateQueries({ queryKey }),
			qc.invalidateQueries({ queryKey: modelCatalogKeys.all }),
		]);
	};
	useEffect(() => {
		if (probed.current || !status.data?.installed || status.data.probe.state !== "not_checked")
			return;
		probed.current = true;
		void request(`${PATH}/models/refresh`, { method: "POST" })
			.then(() => {
				void qc.invalidateQueries({ queryKey });
				void qc.invalidateQueries({ queryKey: modelCatalogKeys.all });
			})
			.catch(() => undefined);
	}, [qc, status.data]);
	useEffect(() => {
		if (login.data?.state !== "success" || completed.current === login.data.id) return;
		completed.current = login.data.id;
		void request(`${PATH}/models/refresh`, { method: "POST" })
			.catch(() => undefined)
			.finally(() => {
				void qc.invalidateQueries({ queryKey });
				void qc.invalidateQueries({ queryKey: modelCatalogKeys.all });
			});
	}, [login.data, qc]);
	const run = async (action: () => Promise<unknown>) => {
		if (working.current) return;
		working.current = true;
		setBusy(true);
		setError(undefined);
		try {
			await action();
		} catch (error) {
			setError(error instanceof Error ? error.message : t("failed"));
		} finally {
			working.current = false;
			setBusy(false);
		}
	};
	if (!data) return <Text c="dimmed">{t(status.isError ? "failed" : "loading")}</Text>;
	const config = { ...data.config, ...draft };
	const models = data.probe.catalog?.models ?? [];
	const levels = data.probe.catalog?.thoughtLevels ?? ["low", "medium", "high", "xhigh"];
	return (
		<Stack gap="sm">
			{data.unknownTools.length > 0 && (
				<Alert color="red" title={t("unmapped")}>
					{data.unknownTools.join("、")}
				</Alert>
			)}
			{(error ?? login.data?.error) && <Alert color="red">{error ?? login.data?.error}</Alert>}
			{data.switchIncomplete && <Alert color="yellow">{t("incomplete")}</Alert>}
			<Group>
				<Badge color={data.probe.state === "ready" && !data.config.disabled ? "green" : "gray"}>
					{t(
						data.config.disabled ? "disabled" : !data.installed ? "notInstalled" : data.probe.state,
					)}
				</Badge>
				{data.probe.version && <Text size="sm">{data.probe.version}</Text>}
				<Button
					size="xs"
					variant="light"
					disabled={!data.installed || busy || activeLogin}
					onClick={() => void run(refresh)}
				>
					{t("refresh")}
				</Button>
			</Group>
			<Switch
				label={t("enabled")}
				checked={!config.disabled}
				onChange={(event) => setDraft({ ...draft, disabled: !event.currentTarget.checked })}
			/>
			<TextInput
				label={t("executable")}
				placeholder="agy"
				value={config.executablePath ?? ""}
				onChange={(event) => setDraft({ ...draft, executablePath: event.currentTarget.value })}
			/>
			<Select
				label={t("model")}
				placeholder={t("default")}
				clearable
				data={models.map(({ id, name }) => ({ value: id, label: name }))}
				value={config.defaultModel || null}
				onChange={(value) => setDraft({ ...draft, defaultModel: value ?? "" })}
			/>
			<Select
				label={t("effort")}
				placeholder={t("default")}
				clearable
				data={levels}
				value={config.defaultThoughtLevel ?? null}
				onChange={(value) =>
					setDraft({ ...draft, defaultThoughtLevel: value as ThoughtLevel | null })
				}
			/>
			<TextInput
				label={t("reflection")}
				description={t("reflectionDescription")}
				value={config.reflectionModel ?? ""}
				placeholder="provider:model"
				onChange={(event) => setDraft({ ...draft, reflectionModel: event.currentTarget.value })}
			/>
			<Switch
				label={t("autoSwitch")}
				disabled={!data.windowsAccounts}
				checked={config.autoSwitchAccount ?? false}
				onChange={(event) => setDraft({ ...draft, autoSwitchAccount: event.currentTarget.checked })}
			/>
			<Group>
				<Button
					disabled={!Object.keys(draft).length || activeLogin}
					loading={busy}
					onClick={() =>
						void run(async () => {
							await request(PATH, { method: "PATCH", body: JSON.stringify(draft) });
							setDraft({});
							await refresh();
						})
					}
				>
					{t("save")}
				</Button>
			</Group>
			{models.length > 0 && (
				<Stack gap="xs">
					<Text fw={600}>{t("visibleModels")}</Text>
					{models.map(({ id, name }) => (
						<Switch
							key={id}
							label={name}
							checked={!hiddenModels.has(`antigravity:${id}`)}
							onChange={() => onToggleHidden(`antigravity:${id}`)}
						/>
					))}
				</Stack>
			)}
			{data.windowsAccounts && (
				<Stack gap="xs">
					<Text fw={600}>{t("accounts")}</Text>
					<Group>
						<Button
							variant="light"
							disabled={!data.installed || busy || activeLogin}
							onClick={() =>
								void run(async () => {
									const result = await request<Login>(`${PATH}/login`, { method: "POST" });
									setCode("");
									setFlowId(result.id);
								})
							}
						>
							{t("login")}
						</Button>
						<Button
							variant="subtle"
							disabled={!data.installed || busy || activeLogin}
							onClick={() =>
								void run(async () => {
									await request(`${PATH}/accounts/capture`, { method: "POST" });
									await refresh();
								})
							}
						>
							{t("capture")}
						</Button>
					</Group>
					{activeLogin && (
						<Stack gap="xs">
							<Text size="sm">
								{t(login.data?.state === "submitted" ? "submitted" : "loginHint")}
							</Text>
							{login.data?.state === "waiting" && login.data.authUrl && (
								<>
									<Button
										variant="subtle"
										component="a"
										href={login.data.authUrl}
										target="_blank"
										rel="noopener noreferrer"
									>
										{t("openGoogle")}
									</Button>
									<PasswordInput
										label={t("code")}
										value={code}
										maxLength={4096}
										autoComplete="off"
										onChange={(event) => setCode(event.currentTarget.value)}
									/>
									<Button
										disabled={busy || !code.trim()}
										onClick={() =>
											void run(async () => {
												const payload = JSON.stringify({ code });
												setCode("");
												qc.setQueryData(
													loginKey,
													await request<Login>(`${PATH}/login/${flowId}/submit`, {
														method: "POST",
														body: payload,
													}),
												);
											})
										}
									>
										{t("submit")}
									</Button>
								</>
							)}
							<Button
								variant="subtle"
								disabled={busy}
								onClick={() =>
									void run(async () => {
										setCode("");
										await request(`${PATH}/login/${flowId}`, { method: "DELETE" });
										await login.refetch();
									})
								}
							>
								{t("cancel")}
							</Button>
						</Stack>
					)}
					{login.data?.state === "success" && <Alert color="green">{t("loggedIn")}</Alert>}
					{data.accounts.map((account) => (
						<Group key={account.id} justify="space-between">
							<Text size="sm">{account.email ?? `${t("account")} ${account.id.slice(0, 8)}`}</Text>
							<Group gap="xs">
								{account.id === data.activeId ? (
									<Badge color="green">{t("active")}</Badge>
								) : (
									<Button
										variant="subtle"
										size="xs"
										disabled={busy || activeLogin}
										onClick={() =>
											void run(async () => {
												await request(`${PATH}/accounts/${account.id}/switch`, { method: "POST" });
												await refresh();
											})
										}
									>
										{t("switch")}
									</Button>
								)}
								<Button
									variant="subtle"
									color="red"
									size="xs"
									disabled={busy || activeLogin}
									onClick={async () => {
										if (!(await confirm({ message: t("removeConfirm") }))) return;
										await run(async () => {
											await request(`${PATH}/accounts/${account.id}`, { method: "DELETE" });
											await qc.invalidateQueries({ queryKey });
										});
									}}
								>
									{t("remove")}
								</Button>
							</Group>
						</Group>
					))}
				</Stack>
			)}
		</Stack>
	);
}
