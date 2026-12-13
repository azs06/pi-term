/*
 * The parts of the page that come in a chunk of their own (App.tsx Later): the large ones a load rarely shows first.
 * One chunk, not one each: what they share with the rest of the page would otherwise be split into a chunk per
 * combination of them, each fetched before the first paint.
 */
export { AgentPage } from "./agents/AgentPage.tsx";
export { ChangesPage, ChangesPanel } from "./changes/Changes.tsx";
export { DiffDialog } from "./projects/DiffDialog.tsx";
export { FilesPanel } from "./projects/FilesPanel.tsx";
export { ProjectPage } from "./projects/ProjectPage.tsx";
export { ProjectSheet } from "./projects/ProjectSheet.tsx";
export { ProjectTrashDialog } from "./projects/ProjectTrashDialog.tsx";
export { Viewer } from "./projects/Viewer.tsx";
export { SettingsPage } from "./settings/SettingsPage.tsx";
export { TodayPage } from "./pages/TodayPage.tsx";
export { MemoryPage } from "./pages/MemoryPage.tsx";
export { ArtifactsPage } from "./pages/ArtifactsPage.tsx";
export { UsagePage } from "./pages/UsagePage.tsx";
