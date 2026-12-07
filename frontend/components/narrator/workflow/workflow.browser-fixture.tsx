import "@mantine/core/styles.css";
import "../../../styles/wco.css";
import { Button, MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
	useLocation,
	useNavigate,
	useParams,
} from "@tanstack/react-router";
import i18next from "i18next";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { confirmAuthUser, setToken } from "../../../lib/api/client";
import { getRecentTabsScope } from "../../../lib/recent-tabs-owner";
import { useWcoTitlebarRows } from "../../../lib/wco-titlebar";
import {
	readWorkflowView,
	type WorkflowView,
	workflowViewSearchValue,
} from "../../../lib/workflow-ui";
import common from "../../../locales/en/common.json";
import errors from "../../../locales/en/errors.json";
import narrator from "../../../locales/en/narrator.json";
import narrators from "../../../locales/en/narrators.json";
import nav from "../../../locales/en/nav.json";
import settings from "../../../locales/en/settings.json";
import { RecentTabList } from "../../nav/RecentTabs";
import { CreateNarratorModal } from "../CreateNarratorModal";
import { NarratorHeaderLayout } from "../header/NarratorHeaderLayout";
import { NarratorPanelHeaderTitle } from "../header/NarratorPanelHeaderTitle";
import {
	WORKFLOW_VIEW_WIDTHS,
	WorkflowViewControl,
	workflowTitleBadge,
} from "./WorkflowViewControl";
import { WorkflowGraphHeader, WorkflowViewFrame } from "./WorkflowViewFrame";

const i18n = i18next.createInstance();
await i18n.init({
	lng: "en",
	fallbackLng: "en",
	resources: { en: { common, errors, nav, narrator, narrators, settings } },
});
const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
confirmAuthUser(setToken("workflow-browser-fixture"), "fixture-user");

function FixturePage() {
	const scope = getRecentTabsScope();
	if (!scope) throw new Error("Missing workflow fixture scope");
	const { narratorId } = useParams({ strict: false });
	const view = readWorkflowView((useLocation().search as { workflowView?: unknown }).workflowView);
	const navigate = useNavigate();
	const [createOpened, setCreateOpened] = useState(false);
	const id = narratorId ?? "root";
	const titlebarRef = useWcoTitlebarRows(id !== "plain");
	const [headerDrags, setHeaderDrags] = useState(0);
	const onView = (view: WorkflowView) =>
		void navigate({
			to: "/narrators/$narratorId",
			params: { narratorId: id },
			search: (previous) => ({ ...previous, workflowView: workflowViewSearchValue(view) }),
			replace: true,
		});
	return (
		<div className="fixture-shell">
			<aside>
				<Button onClick={() => setCreateOpened(true)}>Create fixture narrator</Button>
				<RecentTabList filter="narrator" />
			</aside>
			<main className="fixture-main" data-header-drags={headerDrags}>
				{id === "plain" ? (
					<div data-chat-probe={id}>Chat: {id}</div>
				) : (
					<WorkflowViewFrame
						rootId="root"
						scope={scope}
						narratorId={id}
						view={view}
						onOpenSession={(narratorId) =>
							void navigate({
								to: "/narrators/$narratorId",
								params: { narratorId },
								search: { workflowView: "split" },
							})
						}
						titlebarRef={titlebarRef}
						graphHeader={
							<WorkflowGraphHeader
								narratorId={id}
								title={id}
								view={view}
								onView={onView}
								onBack={() => {}}
								mobile={false}
							/>
						}
					>
						<NarratorHeaderLayout
							titleFullWidth={112}
							showTitleActions
							fixedTitleExtraWidth={workflowTitleBadge.width}
							titleControl={WORKFLOW_VIEW_WIDTHS}
							surfacedToolCount={1}
							onHeaderPointerDown={() => setHeaderDrags((count) => count + 1)}
						>
							{({ titleWidth, compactTitleControl }) => (
								<>
									<div style={{ display: "flex", gap: 8, alignItems: "center" }}>
										<NarratorPanelHeaderTitle
											narratorId={id}
											narrator={{ title: id }}
											hostOwnsTitle={false}
											isWorkspacePreview={false}
											titleFullWidth={titleWidth}
											badge={workflowTitleBadge.element}
										/>
										<WorkflowViewControl
											view={view}
											onView={onView}
											compact={compactTitleControl}
										/>
									</div>
									<button
										type="button"
										data-chat-tool
										style={{ marginLeft: "auto", width: 22 }}
										aria-label="Tools"
									>
										...
									</button>
								</>
							)}
						</NarratorHeaderLayout>
						<div data-chat-probe={id}>Chat: {id}</div>
					</WorkflowViewFrame>
				)}
			</main>
			<CreateNarratorModal
				opened={createOpened}
				initialCwd="/empty"
				onClose={() => setCreateOpened(false)}
			/>
		</div>
	);
}

const root = createRootRoute();
const route = createRoute({
	getParentRoute: () => root,
	path: "/narrators/$narratorId",
	component: FixturePage,
});
const router = createRouter({
	routeTree: root.addChildren([route]),
	defaultErrorComponent: ({ error }) => <pre>{error.stack ?? error.message}</pre>,
});
const mount = document.getElementById("root");
if (!mount) throw new Error("Missing mount point");
createRoot(mount).render(
	<QueryClientProvider client={query}>
		<I18nextProvider i18n={i18n}>
			<MantineProvider forceColorScheme="light">
				<RouterProvider router={router} />
			</MantineProvider>
		</I18nextProvider>
	</QueryClientProvider>,
);
