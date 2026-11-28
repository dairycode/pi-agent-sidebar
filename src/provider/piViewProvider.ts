import { exec } from "node:child_process";
import { copyFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as vscode from "vscode";
import { AsyncQueue } from "./asyncQueue.js";
import {
	AttachmentStore,
	imageMimeTypeFromPath,
} from "../services/attachmentStore.js";
import { probePiBinary, type BinaryProbeResult } from "../rpc/binaryProbe.js";
import {
	PI_PACKAGE_NAME,
	resolveWindowsPiLaunch,
} from "../rpc/windowsPiLaunch.js";
import {
	PiCapabilityTracker,
	type PiCapabilityName,
} from "../rpc/piCapabilities.js";
import { shouldSnapshotFileReference } from "../../shared/composerReferences.js";
import {
	MAX_MISSED_REPLIES,
	MissedReplyQueue,
	isReplayableReply,
} from "./missedReplies.js";
import { PiRpcClient } from "../rpc/piRpcClient.js";
import { buildPrompt } from "../services/promptBuilder.js";
import {
	restoreSkillCommand,
	singleLine,
	splitInjectedContext,
	stripPlaceholderPrompt,
} from "../services/forkPromptRestore.js";
import {
	parseCommandsResponse,
	parseForkMessagesResponse,
	parseMessagesWindow,
	parseModelsResponse,
	parsePiState,
	parsePiStats,
	parseSessionChangeResult,
	parseThinkingLevelsResponse,
	parseUserMessageImages,
	validateRpcEvent,
} from "../rpc/rpcValidation.js";
import {
	deleteProjectSession,
	listProjectSessions,
	resolveSessionDirectory,
} from "../services/sessionStore.js";
import { streamingBehaviorFor } from "./deliveryPolicy.js";
import {
	parseWebviewMessage,
	type HostToWebviewMessage,
	type JsonRecord,
	type PastedImage,
	type PiModel,
	type PiState,
	type PiStats,
	type SubmitDelivery,
	type WorkspaceEntrySuggestion,
} from "../../shared/protocol.js";
import {
	ComposerReferenceStore,
	MAX_TOTAL_COMPOSER_REFERENCE_BYTES,
} from "./composerReferenceStore.js";
import { createWebviewDocument } from "../webviewDocument.js";
import {
	parseDroppedResource,
	WorkspaceResources,
} from "../services/workspaceResources.js";
import { WorkspaceFileSearch } from "../services/workspaceFileSearch.js";
import { TranscriptMedia } from "../services/transcriptMedia.js";
import { ExtensionUiController } from "./extensionUiController.js";
import { WebviewMessageRouter } from "./webviewMessageRouter.js";
import {
	assertSessionMutationAllowed,
	assertSessionMutationIdle,
} from "./sessionMutation.js";

const VIEW_TYPE = "piAgentSidebar.chatView";

/** Destinations offered by the share flow for pi's exported HTML file. */
type ShareDestination = "saveFile" | "openInBrowser" | "runShareCommand";

/**
 * How many of the newest messages a snapshot carries.
 *
 * pi's `get_messages` returns the whole session and has no pagination, so a long
 * session sends megabytes that the webview cannot show: it renders the newest 150
 * messages (`MAX_RENDERED_MESSAGES`) and reports the rest as omitted. The limit
 * here only has to stay comfortably above that cap. In a real session about half
 * the messages are renderable — nearly every tool result is paired with an
 * assistant message that carries the call — so 600 leaves roughly 300 slots, twice
 * the cap. Raising the webview's cap toward 300 would start thinning the
 * transcript, so keep the two in step.
 */
const SNAPSHOT_MESSAGE_LIMIT = 600;
const LONG_COMMAND_TIMEOUT_MS = 10 * 60_000;
const SESSION_REPLACEMENT_TIMEOUT_MS = 5_000;
const SESSION_REPLACEMENT_POLL_MS = 50;
const RESERVED_ARGUMENTS = new Set([
	"--mode",
	"--session",
	"--session-dir",
	"--continue",
	"-c",
	"--resume",
	"-r",
]);

export type PresetPromptKind =
	| "explainSelection"
	| "explainFile"
	| "refactorSelection"
	| "generateTests"
	| "explainDiagnostics";

const PRESET_INSTRUCTIONS: Record<PresetPromptKind, string> = {
	explainSelection:
		"Explain what the selected code does, step by step, and note anything surprising or risky.",
	explainFile:
		"Explain what this file does, its main responsibilities, and how its pieces fit together.",
	refactorSelection:
		"Refactor the selected code for clarity and maintainability without changing its behavior. Explain the key changes.",
	generateTests:
		"Write focused unit tests for the selected code using the project's existing test framework and conventions.",
	explainDiagnostics:
		"Explain the reported diagnostics for the selected code and propose a fix.",
};

class RuntimeUnavailableError extends Error {}

/**
 * A pi extension refused a session mutation. Cancellation is a neutral outcome
 * (`success: true` with `data.cancelled: true`), so it must not surface as an
 * error toast.
 */
class SessionMutationCancelledError extends Error {}

interface SessionIdentity {
	sessionId?: string;
	sessionFile?: string;
}

export class PiViewProvider
	implements vscode.WebviewViewProvider, vscode.Disposable
{
	public static readonly viewType = VIEW_TYPE;

	private view: vscode.WebviewView | undefined;
	private client: PiRpcClient | undefined;
	private startPromise: Promise<void> | undefined;
	private workspaceFolder: vscode.WorkspaceFolder | undefined;
	private state: PiState = {};
	private models: PiModel[] = [];
	private thinkingLevels: string[] = ["off"];
	private streaming = false;
	private disposed = false;
	private webviewReady = false;
	private composerFocusRequestSequence = Date.now();
	private pendingComposerFocusRequestId: number | undefined;
	private workspaceGeneration = 0;
	private snapshotSequence = 0;
	/**
	 * Set when a post is refused because the view is hidden.
	 *
	 * `retainContextWhenHidden` keeps the DOM alive, but the editor still drops
	 * messages aimed at a hidden view. Tracking the refusal means becoming visible
	 * again only costs a snapshot when something was actually missed — collapsing
	 * and expanding an idle session leaves the retained view untouched.
	 */
	private missedPostWhileHidden = false;
	/**
	 * Replies the view refused because it was hidden.
	 *
	 * The webview cannot tell a dropped reply from one still in flight, and it never
	 * asks twice for the same answer, so these are replayed on reveal rather than
	 * left to the snapshot. See `MissedReplyQueue` for which replies qualify.
	 */
	private readonly missedReplies = new MissedReplyQueue();
	private shutdownPromise: Promise<void> | undefined;
	private statusBarItem: vscode.StatusBarItem | undefined;
	private readonly sessionMutations = new AsyncQueue();
	private sessionMutationPending = 0;
	private readonly capabilities = new PiCapabilityTracker();
	private readonly attachmentStore: AttachmentStore;
	private readonly workspaceResources: WorkspaceResources;
	private readonly composerReferenceStore: ComposerReferenceStore;
	private readonly workspaceFileSearch = new WorkspaceFileSearch();
	private readonly extensionUiController: ExtensionUiController;
	private readonly webviewMessageRouter: WebviewMessageRouter;
	private readonly transcriptMedia = new TranscriptMedia(
		() =>
			(vscode.workspace.workspaceFolders ?? []).map((entry) => entry.uri.fsPath),
		() => this.workspaceFolder?.uri.fsPath,
	);

	public constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly output: vscode.OutputChannel,
	) {
		this.attachmentStore = new AttachmentStore(context.globalStorageUri.fsPath);
		this.workspaceResources = new WorkspaceResources(() =>
			this.selectWorkspaceFolder(),
		);
		this.composerReferenceStore = new ComposerReferenceStore(output);
		this.extensionUiController = new ExtensionUiController({
			output,
			isCurrentClient: (client) => this.client === client,
			post: async (message) => {
				await this.post(message as HostToWebviewMessage);
			},
			notify: (client, response) => this.notifyExtensionUiResponse(client, response),
			setTitle: (title) => {
				if (this.view) this.view.title = title;
			},
		});
		this.webviewMessageRouter = new WebviewMessageRouter({
			onReady: async () => {
				this.webviewReady = true;
				await Promise.all([this.syncAttachments(), this.syncComposerReferences()]);
				const wasRunning = Boolean(this.client?.isRunning);
				await this.ensureClient();
				if (wasRunning) await this.refreshSnapshot();
			},
			onComposerFocused: (requestId) => {
				if (requestId === this.pendingComposerFocusRequestId) {
					this.pendingComposerFocusRequestId = undefined;
				}
			},
			respondToAction: (actionId, operation) => this.respondToAction(actionId, operation),
			onSubmit: (message) => this.submitPrompt(message.text, message.attachmentIds, message.references, message.delivery),
			onAbort: () => this.abortPrompt(),
			onNewSession: async () => {
				this.assertNoSessionMutationPending();
				if (!(await this.createNewSession(false))) throw new SessionMutationCancelledError("New session was cancelled by a pi extension.");
			},
			onCloneSession: async () => {
				this.assertNoSessionMutationPending();
				await this.cloneSession();
			},
			onShareSession: () => this.shareSession(),
			onListForkCandidates: () => this.sendForkCandidates(),
			onForkSession: async (entryId) => {
				this.assertNoSessionMutationPending();
				await this.forkSession(entryId);
			},
			onSwitchSession: (sessionPath) => this.switchSession(sessionPath),
			onDeleteSession: (sessionPath) => this.deleteSession(sessionPath),
			onRenameSession: (name) => this.applySessionName(name),
			onSetModel: (provider, modelId) => this.setModel(provider, modelId),
			onSetThinking: (level) => this.setThinkingLevel(level),
			onCompact: () => this.compactSession(),
			onRestart: () => this.startClient(true),
			onListSessions: () => this.sendSessionList(),
			onListCommands: () => this.sendCommandList(),
			onListWorkspaceFiles: (requestId, query) => this.sendWorkspaceFileList(requestId, query),
			onResolveMedia: (requestId, sources) => this.sendResolvedMedia(requestId, sources),
			onPickAttachments: () => this.pickAttachments(),
			onAddResources: (resources) => this.addResources(resources),
			onPasteImages: async (images) => {
				await this.attachmentStore.storePastedImages(images);
				await this.syncAttachments();
			},
			onRemoveAttachment: async (id) => {
				await this.attachmentStore.remove(id);
				await this.syncAttachments();
			},
			onRemoveComposerReference: (id, revision) => this.removeComposerReference(id, revision),
			onOpenComposerReference: (id) => this.openComposerReference(id),
			onOpenExternal: (href) => this.openExternal(href),
			onOpenResource: (uri, line) => this.workspaceResources.openResource(uri, line),
			onOpenWorkspacePath: (workspacePath, line) => this.workspaceResources.openWorkspacePath(workspacePath, line),
			onShowLogs: () => this.output.show(true),
		});
		void this.attachmentStore.initialize().catch((error: unknown) => {
			this.output.appendLine(`[attachments] ${toErrorMessage(error)}`);
		});
	}

	public resolveWebviewView(view: vscode.WebviewView): void {
		this.view = view;
		this.webviewReady = false;
		view.webview.options = {
			enableScripts: true,
			localResourceRoots: [
				vscode.Uri.joinPath(this.context.extensionUri, "dist", "webview"),
				// Transcript images live outside the extension bundle. `asWebviewUri`
				// returns a URI for anything, but the editor only serves files under a
				// root, so without these the picture 404s and the sidebar looks broken.
				...this.transcriptMedia.roots().map((root) => vscode.Uri.file(root)),
			],
		};
		view.webview.html = this.getHtml(view.webview);

		const messageDisposable = view.webview.onDidReceiveMessage(
			(message: unknown) => {
				void this.handleWebviewMessage(message);
			},
		);
		// `retainContextWhenHidden` keeps the DOM alive across a collapse, but the
		// editor refuses to deliver messages to a hidden view — so any pi event that
		// arrived while collapsed was dropped and the transcript came back stale.
		// Re-syncing on the way back fills that gap.
		const visibilityDisposable = view.onDidChangeVisibility(() => {
			if (!view.visible || this.view !== view || !this.webviewReady) return;
			void this.resyncAfterHidden();
		});
		const disposeDisposable = view.onDidDispose(() => {
			messageDisposable.dispose();
			visibilityDisposable.dispose();
			disposeDisposable.dispose();
			if (this.view === view) {
				this.view = undefined;
				this.webviewReady = false;
			}
		});

		void this.post({
			type: "bootstrap",
			phase: "starting",
			detail: "Starting pi...",
		});
	}

	public async reveal(): Promise<void> {
		await vscode.commands.executeCommand(`${VIEW_TYPE}.focus`);
	}

	/**
	 * Brings the webview back in step after it was hidden.
	 *
	 * Skipped unless a post was actually refused while hidden: a snapshot rebuilds
	 * the whole transcript DOM and resets the reader's scroll position, so paying
	 * that on every expand made an idle session flicker for no reason.
	 *
	 * Only runs when a pi process is already up: with no client there is nothing to
	 * snapshot, and `ready` handles the initial start. Failures are logged rather
	 * than surfaced — the view still holds its retained content, so a missed resync
	 * is a staleness problem, not a broken view.
	 */
	private async resyncAfterHidden(): Promise<void> {
		if (!this.missedPostWhileHidden) return;
		this.missedPostWhileHidden = false;
		try {
			// Replies come first and do not depend on pi: an `actionResult` for a request
			// the view made before it was hidden has to arrive whether or not the process
			// is still running, or the composer stays latched with no way back.
			await this.flushMissedReplies();
			if (!this.client?.isRunning) return;
			await Promise.all([this.syncAttachments(), this.syncComposerReferences()]);
			await this.refreshSnapshot();
		} catch (error) {
			this.output.appendLine(`[visibility] ${toErrorMessage(error)}`);
		}
	}

	/**
	 * Re-sends the replies a hidden view refused.
	 *
	 * The snapshot cannot stand in for these: a re-sync only rebuilds the
	 * transcript, while each of these answers a request the webview made and will not
	 * repeat.
	 */
	private async flushMissedReplies(): Promise<void> {
		for (const reply of this.missedReplies.drain()) {
			// `post` queues it again if the view went hidden mid-flush.
			await this.post(reply);
		}
	}

	public async focusInputWithSelection(
		editor: vscode.TextEditor | undefined,
	): Promise<void> {
		if (editor && !editor.selection.isEmpty) {
			try {
				const id = this.composerReferenceStore.captureSelection(editor);
				await this.composerReferenceStore.enrichWithSymbol(id, editor);
			} catch (error) {
				void vscode.window.showWarningMessage(toErrorMessage(error));
			}
		}
		this.composerFocusRequestSequence += 1;
		this.pendingComposerFocusRequestId = this.composerFocusRequestSequence;
		await this.reveal();
		await Promise.all([this.syncAttachments(), this.syncComposerReferences()]);
	}

	public async addExplorerResources(
		primary: vscode.Uri | undefined,
		selected: readonly vscode.Uri[] | undefined,
	): Promise<void> {
		const uris =
			selected && selected.length > 0 ? selected : primary ? [primary] : [];
		if (uris.length === 0) return;
		await this.registerComposerReferences(uris);
		this.composerFocusRequestSequence += 1;
		this.pendingComposerFocusRequestId = this.composerFocusRequestSequence;
		await this.reveal();
		await this.syncComposerReferences();
	}

	public async runPresetPrompt(
		kind: PresetPromptKind,
		editor: vscode.TextEditor | undefined,
	): Promise<void> {
		if (!editor) {
			void vscode.window.showInformationMessage(
				"Open a file in the editor to use this Pi action.",
			);
			return;
		}
		const needsSelection =
			kind === "explainSelection" ||
			kind === "refactorSelection" ||
			kind === "generateTests" ||
			kind === "explainDiagnostics";
		// A whole-document range stands in for a missing selection, but only as the
		// range the reference is taken from. Writing it back into `editor.selection`
		// left the user's file selected merely because they asked pi about it, and
		// moved their cursor while the preset ran.
		const referenceRange =
			needsSelection && editor.selection.isEmpty
				? new vscode.Selection(
						editor.document.positionAt(0),
						editor.document.positionAt(editor.document.getText().length),
					)
				: undefined;
		try {
			if (kind === "explainFile") {
				const { document } = editor;
				if (shouldSnapshotFileReference(document.uri.scheme, document.isDirty)) {
					const fullRange = new vscode.Selection(
						document.positionAt(0),
						document.positionAt(document.getText().length),
					);
					this.composerReferenceStore.captureSelection(
						editor,
						fullRange,
						MAX_TOTAL_COMPOSER_REFERENCE_BYTES,
					);
				} else {
					this.composerReferenceStore.captureFile(document.uri);
				}
			} else {
				const id = this.composerReferenceStore.captureSelection(
					editor,
					referenceRange,
				);
				await this.composerReferenceStore.enrichWithSymbol(id, editor);
			}
		} catch (error) {
			void vscode.window.showWarningMessage(toErrorMessage(error));
		}
		this.composerFocusRequestSequence += 1;
		this.pendingComposerFocusRequestId = this.composerFocusRequestSequence;
		await this.reveal();
		await this.syncComposerReferences();
		await this.post({
			type: "setComposerText",
			text: PRESET_INSTRUCTIONS[kind],
		});
	}

	/**
	 * Shares the current session through pi's `export_html` output. The extension
	 * only routes the file pi produced — save it, preview it in a browser, or
	 * hand it to the user's own pipeline via `piAgentSidebar.shareCommand`.
	 */
	public async shareSession(): Promise<void> {
		const shareCommand = this.configuredShareCommand();
		const picked = await vscode.window.showQuickPick(
			this.shareDestinations(shareCommand),
			{
				title: "Share Session",
				placeHolder:
					"The exported HTML contains the whole conversation, including code and tool output.",
			},
		);
		if (!picked) return;
		const client = await this.ensureClient();
		if (picked.shareDestination === "saveFile") {
			await this.shareSessionAsFile(client);
			return;
		}
		const exportedPath = await this.exportSessionHtmlToFile(
			client,
			this.temporaryExportPath(),
		);
		if (picked.shareDestination === "openInBrowser") {
			await vscode.env.openExternal(vscode.Uri.file(exportedPath));
			return;
		}
		await this.runConfiguredShareCommand(shareCommand, exportedPath);
	}

	private shareDestinations(
		shareCommand: string,
	): Array<vscode.QuickPickItem & { shareDestination: ShareDestination }> {
		const destinations: Array<
			vscode.QuickPickItem & { shareDestination: ShareDestination }
		> = [
			{
				shareDestination: "saveFile",
				label: "$(save) Save as HTML File…",
				detail: "Choose where to keep the exported conversation.",
			},
			{
				shareDestination: "openInBrowser",
				label: "$(browser) Open in Browser",
				detail: "Export to a temporary file and open it in the default browser.",
			},
		];
		if (shareCommand) {
			destinations.push({
				shareDestination: "runShareCommand",
				label: "$(run) Run Share Command",
				detail: shareCommand,
			});
		}
		return destinations;
	}

	private async shareSessionAsFile(client: PiRpcClient): Promise<void> {
		const target = await vscode.window.showSaveDialog({
			title: "Export Session to HTML",
			defaultUri: this.shareExportDefaultUri(),
			filters: { HTML: ["html"] },
		});
		if (!target) return;
		const exportedPath = await this.exportSessionHtmlToFile(
			client,
			target.fsPath,
		);
		const choice = await vscode.window.showInformationMessage(
			`Session exported to ${exportedPath}`,
			"Reveal File",
			"Open in Browser",
		);
		if (choice === "Reveal File") await this.revealExportedFile(exportedPath);
		else if (choice === "Open in Browser")
			await vscode.env.openExternal(vscode.Uri.file(exportedPath));
	}

	/**
	 * Exports through pi's `export_html`, preferring its `outputPath` so the file
	 * lands where the share flow needs it. Builds without that parameter reject
	 * the request; those get pi's default export location and a copy to the
	 * requested path (copy + delete, not rename, because tmpdir and the target
	 * may sit on different volumes).
	 */
	private async exportSessionHtmlToFile(
		client: PiRpcClient,
		requestedPath: string,
	): Promise<string> {
		let exportedPath: string | undefined;
		try {
			exportedPath = readExportedFilePath(
				await client.request({ type: "export_html", outputPath: requestedPath }),
			);
		} catch {
			// Builds without outputPath support reject the request; fall through to
			// the plain export below.
		}
		if (exportedPath) return exportedPath;
		const fallbackPath = readExportedFilePath(
			await client.request({ type: "export_html" }),
		);
		if (!fallbackPath) {
			throw new Error("Pi did not return an exported file path.");
		}
		if (fallbackPath !== requestedPath) {
			await copyFile(fallbackPath, requestedPath);
			await rm(fallbackPath, { force: true });
		}
		return requestedPath;
	}

	/**
	 * `revealInOS` is a local-window command; in remote workspaces the file lives
	 * on the remote host, so failing over to copying the path keeps the action
	 * useful instead of surfacing an opaque command error.
	 */
	private async revealExportedFile(exportedPath: string): Promise<void> {
		try {
			await vscode.commands.executeCommand(
				"revealInOS",
				vscode.Uri.file(exportedPath),
			);
		} catch {
			await vscode.env.clipboard.writeText(exportedPath);
			void vscode.window.showInformationMessage(
				`Revealing files is unavailable in this window; path copied: ${exportedPath}`,
			);
		}
	}

	/**
	 * The command comes from the user's own settings, so the extension stays out
	 * of accounts and uploads: it only hands the exported file to whatever
	 * pipeline the user configured.
	 */
	private runConfiguredShareCommand(
		shareCommand: string,
		exportedPath: string,
	): Promise<void> {
		return new Promise((resolve, reject) => {
			exec(
				renderedShareCommand(shareCommand, exportedPath),
				{ timeout: 120_000 },
				(error, stdout, stderr) => {
					if (!error) {
						resolve();
						return;
					}
					const detail = `${stderr}\n${stdout}`.trim().slice(-500);
					reject(
						new Error(`Share command failed: ${detail || error.message}`),
					);
				},
			);
		});
	}

	private configuredShareCommand(): string {
		const value = vscode.workspace
			.getConfiguration("piAgentSidebar")
			.get<string>("shareCommand");
		return typeof value === "string" ? value.trim() : "";
	}

	private exportFileStem(): string {
		const raw =
			typeof this.state.sessionName === "string"
				? this.state.sessionName
				: "";
		const sanitized = raw
			.trim()
			.replace(/[^\w.-]+/gu, "-")
			.replace(/^[-.]+|[-.]+$/gu, "");
		return sanitized || "pi-session";
	}

	private temporaryExportPath(): string {
		return path.join(tmpdir(), `${this.exportFileStem()}-${Date.now()}.html`);
	}

	private shareExportDefaultUri(): vscode.Uri | undefined {
		const folder = vscode.workspace.workspaceFolders?.[0];
		return folder
			? vscode.Uri.joinPath(folder.uri, `${this.exportFileStem()}.html`)
			: undefined;
	}

	public async renameSession(): Promise<void> {
		const name = await vscode.window.showInputBox({
			title: "Rename Pi Session",
			prompt: "Enter a display name for the current session.",
			value:
				typeof this.state.sessionName === "string" ? this.state.sessionName : "",
			ignoreFocusOut: true,
		});
		if (name === undefined) return;
		await this.applySessionName(name);
	}

	/**
	 * Shared rename core for the command palette and webview flows. The name is
	 * applied through pi's public `set_session_name` RPC, which only ever targets
	 * the current session, so non-active sessions cannot be renamed without
	 * switching to them first.
	 */
	private applySessionName(name: string): Promise<void> {
		return this.enqueueSessionMutation(async (generation) => {
			const trimmed = name.trim();
			if (!trimmed) throw new Error("Session name cannot be empty.");
			if (trimmed.length > 200) throw new Error("Session name is too long.");
			const client = await this.ensureClient();
			this.assertSessionMutationContext(client, generation);
			await client.request({ type: "set_session_name", name: trimmed });
			this.assertSessionMutationContext(client, generation);
			await this.refreshSnapshot();
			this.assertSessionMutationContext(client, generation);
			await this.sendSessionList();
		});
	}

	public bindStatusBar(item: vscode.StatusBarItem): void {
		this.statusBarItem = item;
		this.updateStatusBar("starting");
	}

	private updateStatusBar(
		phase: "starting" | "ready" | "disconnected" | "error" | "no-workspace",
	): void {
		const item = this.statusBarItem;
		if (!item) return;
		const modelName = this.state.model?.name ?? this.state.model?.id;
		let icon = "$(sparkle)";
		let label = "Pi";
		switch (phase) {
			case "ready":
				icon = this.streaming ? "$(sync~spin)" : "$(sparkle)";
				label = modelName ? `Pi · ${modelName}` : "Pi";
				break;
			case "starting":
				icon = "$(loading~spin)";
				label = "Pi starting";
				break;
			case "disconnected":
				icon = "$(debug-disconnect)";
				label = "Pi stopped";
				break;
			case "error":
				icon = "$(error)";
				label = "Pi error";
				break;
			case "no-workspace":
				icon = "$(folder)";
				label = "Pi";
				break;
			default:
				break;
		}
		item.text = `${icon} ${label}`;
		const tooltipParts = ["Open Pi Agent"];
		if (modelName) tooltipParts.push(`Model: ${modelName}`);
		if (this.state.thinkingLevel)
			tooltipParts.push(`Thinking: ${this.state.thinkingLevel}`);
		const contextPercent = this.state.contextPercent;
		if (typeof contextPercent === "number")
			tooltipParts.push(`Context: ${contextPercent}%`);
		item.tooltip = tooltipParts.join("\n");
		item.show();
	}

	public async createNewSession(requireConfirmation = true): Promise<boolean> {
		if (requireConfirmation && (this.state.messageCount ?? 0) > 0) {
			const choice = await vscode.window.showWarningMessage(
				"Start a new pi session? The current session remains available in history.",
				{ modal: true },
				"New Session",
			);
			if (choice !== "New Session") return false;
		}
		const references = this.composerReferenceStore.snapshot();
		const attachments = this.attachmentStore.resolve(
			this.attachmentStore.list().map((attachment) => attachment.id),
		);
		return this.enqueueSessionMutation(async (generation) => {
			const client = await this.ensureClient();
			this.assertSessionMutationContext(client, generation);
			const previous = this.sessionIdentity(
				parsePiState(await client.request({ type: "get_state" })),
			);
			this.assertSessionMutationContext(client, generation);
			const result = parseSessionChangeResult(
				await client.request({ type: "new_session" }),
			);
			this.assertSessionMutationContext(client, generation);
			if (result.cancelled) return false;
			await this.waitForSessionReplacement(client, generation, previous);
			this.composerReferenceStore.consume(references);
			await this.attachmentStore.removeResolved(attachments);
			await Promise.all([this.syncAttachments(), this.syncComposerReferences()]);
			await this.refreshSnapshot();
			await this.sendSessionList();
			return true;
		});
	}

	public async restart(): Promise<void> {
		await this.startClient(true);
	}

	public async handleWorkspaceFoldersChanged(): Promise<void> {
		const folders = vscode.workspace.workspaceFolders ?? [];
		if (
			this.workspaceFolder &&
			folders.some(
				(folder) => folder.uri.toString() === this.workspaceFolder?.uri.toString(),
			)
		) {
			return;
		}

		this.workspaceGeneration += 1;
		const pendingStart = this.startPromise;
		const client = this.client;
		this.workspaceFolder = undefined;
		this.state = {};
		this.client = undefined;
		this.composerReferenceStore.clear();
		this.workspaceFileSearch.invalidate();
		this.pendingComposerFocusRequestId = undefined;
		await this.attachmentStore.clear();
		if (client) await client.stop();
		await this.post({
			type: "bootstrap",
			phase: "starting",
			detail: "Workspace changed. Starting pi...",
		});
		await Promise.all([this.syncAttachments(), this.syncComposerReferences()]);
		if (pendingStart) await pendingStart.catch(() => undefined);
		if (this.view) {
			try {
				await this.ensureClient();
			} catch (error) {
				if (!(error instanceof RuntimeUnavailableError)) throw error;
			}
		}
	}

	public shutdown(): Promise<void> {
		if (this.shutdownPromise) return this.shutdownPromise;
		this.disposed = true;
		this.workspaceGeneration += 1;
		const client = this.client;
		this.client = undefined;
		this.shutdownPromise = (async () => {
			if (client) await client.stop();
			await this.sessionMutations.drain();
			await this.attachmentStore.dispose();
			this.workspaceFileSearch.dispose();
		})();
		return this.shutdownPromise;
	}

	public dispose(): void {
		void this.shutdown();
	}

	private async handleWebviewMessage(value: unknown): Promise<void> {
		const message = parseWebviewMessage(value);
		if (!message) {
			this.output.appendLine("[webview] Ignored an invalid message.");
			return;
		}
		try {
			await this.webviewMessageRouter.dispatch(message);
		} catch (error) {
			if (error instanceof RuntimeUnavailableError) return;
			const detail = toErrorMessage(error);
			this.output.appendLine(`[webview] ${detail}`);
			if ("actionId" in message && typeof message.actionId === "string") {
				await this.post({ type: "actionResult", actionId: message.actionId, ok: false, error: detail });
				return;
			}
			if (message.type === "ready") {
				await this.post({ type: "connection", phase: "error", detail });
				return;
			}
			await this.post({ type: "notice", kind: "error", detail });
		}
	}

	private async submitPrompt(
		text: string,
		attachmentIds: unknown,
		referenceIdentities: unknown,
		delivery?: SubmitDelivery,
	): Promise<void> {
		const attachments = this.attachmentStore.resolve(attachmentIds);
		const references = this.composerReferenceStore.resolve(
			referenceIdentities,
			text,
		);
		const client = await this.ensureClient();
		const prompt = await buildPrompt(
			text,
			attachments,
			references.map(({ reference }) => reference),
			this.attachmentStore,
		);
		if (!prompt.message.trim() && prompt.images.length === 0)
			throw new Error("Enter a message or attach context.");
		await client.request({
			type: "prompt",
			message: prompt.message,
			images: prompt.images.length > 0 ? prompt.images : undefined,
			streamingBehavior: streamingBehaviorFor(delivery, this.streaming),
		});
		this.composerReferenceStore.consume(
			references.map(({ reference }) => reference),
		);
		await this.attachmentStore.removeResolved(attachments);
		await Promise.all([this.syncAttachments(), this.syncComposerReferences()]);
	}

	private async abortPrompt(): Promise<void> {
		const client = await this.ensureClient();
		await client.request({ type: "abort" });
	}

	private switchSession(sessionPath: string): Promise<void> {
		return this.enqueueSessionMutation(async (generation) => {
			const client = await this.ensureClient();
			this.assertSessionMutationContext(client, generation);
			const folder = await this.workspaceResources.requireWorkspaceFolder();
			const previousState = parsePiState(
				await client.request({ type: "get_state" }),
			);
			this.assertSessionMutationContext(client, generation);
			const sessions = await listProjectSessions(
				folder.uri.fsPath,
				previousState.sessionFile,
				this.configuredSessionDirectory(folder),
			);
			const target = sessions.find((session) => session.path === sessionPath);
			if (!target) {
				throw new Error("Session is not part of this workspace.");
			}
			if (target.active) return;
			const previous = this.sessionIdentity(previousState);
			const result = parseSessionChangeResult(
				await client.request({
					type: "switch_session",
					sessionPath: target.path,
				}),
			);
			this.assertSessionMutationContext(client, generation);
			if (result.cancelled) {
				throw new SessionMutationCancelledError(
					"Session switch was cancelled by a pi extension.",
				);
			}
			await this.waitForSessionReplacement(
				client,
				generation,
				previous,
				target.path,
			);
			await this.refreshSnapshot();
			await this.sendSessionList();
		});
	}

	private deleteSession(sessionPath: string): Promise<void> {
		return this.enqueueSessionMutation(
			async (generation) => {
				const folder = await this.workspaceResources.requireWorkspaceFolder();
				const client = await this.ensureClient();
				this.assertSessionMutationContext(client, generation, false);
				const freshState = parsePiState(
					await client.request({ type: "get_state" }),
				);
				this.assertSessionMutationContext(client, generation, false);
				this.state = freshState;
				await deleteProjectSession(
					folder.uri.fsPath,
					sessionPath,
					freshState.sessionFile,
					this.configuredSessionDirectory(folder),
				);
				await this.sendSessionList();
			},
			{ requireIdle: false },
		);
	}

	private async setModel(provider: string, modelId: string): Promise<void> {
		if (
			!this.models.some(
				(model) => model.provider === provider && model.id === modelId,
			)
		) {
			throw new Error("Selected model is no longer available.");
		}
		const client = await this.ensureClient();
		await client.request({ type: "set_model", provider, modelId });
		await this.refreshSnapshot();
	}

	private async setThinkingLevel(level: string): Promise<void> {
		if (!this.thinkingLevels.includes(level))
			throw new Error("Thinking level is not supported by this model.");
		const client = await this.ensureClient();
		await client.request({ type: "set_thinking_level", level });
		await this.refreshSnapshot();
	}

	private async compactSession(): Promise<void> {
		const client = await this.ensureClient();
		await client.request({ type: "compact" }, LONG_COMMAND_TIMEOUT_MS);
		await this.refreshSnapshot();
	}

	/**
	 * Duplicates the current active branch into a new session.
	 *
	 * `clone` only ever targets pi's active session — it takes no session path —
	 * so a non-active history row cannot be cloned without switching to it first.
	 * The composer draft, attachments, and references are intentionally left
	 * untouched: cloning does not consume what the user is typing.
	 */
	public cloneSession(): Promise<void> {
		return this.enqueueSessionMutation(async (generation) => {
			const client = await this.ensureClient();
			this.assertSessionMutationContext(client, generation);
			if (!this.capabilities.isAvailable("clone"))
				throw new Error("This pi build does not support cloning sessions.");
			const previous = this.sessionIdentity(
				parsePiState(await client.request({ type: "get_state" })),
			);
			this.assertSessionMutationContext(client, generation);
			const result = parseSessionChangeResult(
				await this.requestCapability(client, "clone", { type: "clone" }),
			);
			this.assertSessionMutationContext(client, generation);
			if (result.cancelled) {
				throw new SessionMutationCancelledError(
					"Clone was cancelled by a pi extension.",
				);
			}
			await this.waitForSessionReplacement(client, generation, previous);
			await this.refreshSnapshot();
			await this.sendSessionList();
		});
	}

	/**
	 * Creates a new session branching from an earlier user prompt.
	 *
	 * The candidate list comes from pi's `get_fork_messages`, so the fork always
	 * travels with a real `entryId`. Entry ids are never derived from transcript
	 * positions, message text, or timestamps: pi owns that identity, and guessing
	 * it would branch from the wrong point.
	 */
	/**
	 * Sends the prompts the active session can fork from.
	 *
	 * Read-only, so it stays out of the mutation queue — holding the queue open
	 * while the reader decides would block every other session action. The chosen
	 * entry id is re-validated against the live session when the fork actually
	 * runs.
	 *
	 * Prompt text is collapsed to one line here rather than in the webview: the
	 * `<pi-context>` block the extension injects would otherwise dominate the row
	 * and bury the reader's own words.
	 */
	public async sendForkCandidates(): Promise<void> {
		const client = await this.ensureClient();
		if (!this.capabilities.isAvailable("forkMessages"))
			throw new Error("This pi build does not support forking sessions.");
		const candidates = parseForkMessagesResponse(
			await this.requestCapability(client, "forkMessages", {
				type: "get_fork_messages",
			}),
		);
		await this.post({
			type: "forkCandidates",
			candidates: candidates.map((candidate) => ({
				...candidate,
				text: singleLine(candidate.text),
			})),
		});
	}

	/**
	 * Forks the session at a prompt the reader already picked in the webview.
	 *
	 * The picker ran outside the mutation queue, so the entry id is re-checked
	 * against the live fork list before use: the session may have moved on, and
	 * pi rejects a stale id with a generic error that would read as a bug.
	 */
	public async forkSession(entryId: string): Promise<void> {
		await this.enqueueSessionMutation(async (generation) => {
			const forkClient = await this.ensureClient();
			this.assertSessionMutationContext(forkClient, generation);
			if (!this.capabilities.isAvailable("fork"))
				throw new Error("This pi build does not support forking sessions.");
			const current = parseForkMessagesResponse(
				await this.requestCapability(forkClient, "forkMessages", {
					type: "get_fork_messages",
				}),
			);
			this.assertSessionMutationContext(forkClient, generation);
			if (!current.some((entry) => entry.entryId === entryId)) {
				throw new Error(
					"That prompt is no longer part of the active session branch.",
				);
			}
			// A fork rewinds to *before* the chosen message, so the message — and
			// the image attachments inside its entry — are gone from the session
			// once the fork RPC returns. Fetch them while the message is still in
			// the active branch. Best-effort: an older pi without `get_entries`
			// must not lose the whole fork restore over images.
			const images = await this.fetchForkImages(forkClient, entryId);
			this.assertSessionMutationContext(forkClient, generation);
			const previous = this.sessionIdentity(
				parsePiState(await forkClient.request({ type: "get_state" })),
			);
			this.assertSessionMutationContext(forkClient, generation);
			const result = parseSessionChangeResult(
				await this.requestCapability(forkClient, "fork", {
					type: "fork",
					entryId,
				}),
			);
			this.assertSessionMutationContext(forkClient, generation);
			// pi returns the forked prompt text alongside `cancelled`, so a cancelled
			// fork must not be mistaken for a successful one that carried text.
			if (result.cancelled) {
				throw new SessionMutationCancelledError(
					"Fork was cancelled by a pi extension.",
				);
			}
			await this.waitForSessionReplacement(forkClient, generation, previous);
			await this.refreshSnapshot();
			await this.sendSessionList();
			if (typeof result.text === "string") {
				// pi returns the model-facing prompt it forked from, which carries the
				// `<pi-context>` block this extension injected when sending. Split it
				// back off: the composer takes the reader's own input, the serialized
				// payloads rebuild the references so their markers stay live, and the
				// context lines rebuild the plain file attachments. Images were
				// fetched from the entry before the fork (see above).
				const { contextBlock, userText } = splitInjectedContext(result.text);
				const { references, attachmentPaths } =
					this.composerReferenceStore.restoreFromContextBlock(contextBlock);
				// Forking replaces the whole draft, attachments included. The stored
				// attachment data can be stale (files deleted, oversized images sent
				// by other pi clients), so a failure here degrades to fewer chips
				// instead of also losing the restored text and references.
				try {
					await this.attachmentStore.clear();
					await this.attachmentStore.restoreFromPaths(attachmentPaths);
					if (images.length > 0) {
						await this.attachmentStore.storePastedImages(images);
					}
					await this.syncAttachments();
				} catch (error: unknown) {
					this.output.appendLine(
						`[attachments] fork attachment restore failed: ${toErrorMessage(error)}`,
					);
				}
				await this.post({
					type: "setComposerText",
					text: stripPlaceholderPrompt(
						restoreSkillCommand(userText),
						references.length > 0 ||
							attachmentPaths.length > 0 ||
							images.length > 0,
					),
					references,
				});
			}
		});
	}

	/**
	 * A fork rewinds to *before* the chosen message (pi points the forked
	 * branch's leaf at the entry's parent), so once the fork RPC returns the
	 * message is no longer in the session and `get_entries` cannot see it. Its
	 * image attachments ride in the entry's content blocks, so they must be
	 * fetched with `get_entries` before forking, keyed by the entry id. An older
	 * pi without that RPC degrades to no image restore instead of failing the
	 * fork.
	 */
	private async fetchForkImages(
		client: PiRpcClient,
		entryId: string,
	): Promise<PastedImage[]> {
		let images: Array<{ mimeType: string; data: string }>;
		try {
			images = parseUserMessageImages(
				await client.request({ type: "get_entries" }),
				entryId,
			);
		} catch (error: unknown) {
			this.output.appendLine(
				`[attachments] could not fetch forked images: ${toErrorMessage(error)}`,
			);
			return [];
		}
		return images.map((image, index) => ({
			name: `forked-image-${index + 1}`,
			mimeType: image.mimeType,
			data: image.data,
		}));
	}

	/**
	 * Sends a command whose availability depends on the pi build.
	 *
	 * A failure only counts as "this pi cannot do that" when pi says the command
	 * is unknown; every other error stays a normal failure of a supported
	 * command. Disabling a capability re-posts it so the webview can hide the
	 * entry point rather than offering an action that always fails.
	 */
	private async requestCapability(
		client: PiRpcClient,
		name: PiCapabilityName,
		command: JsonRecord,
		timeoutMs?: number,
	): Promise<unknown> {
		try {
			const response = await client.request(command, timeoutMs);
			this.capabilities.recordSuccess(name);
			return response;
		} catch (error) {
			if (this.capabilities.recordFailure(name, error)) {
				this.output.appendLine(
					`[capability] Disabled '${name}': ${toErrorMessage(error)}`,
				);
				await this.postCapabilities();
			}
			throw error;
		}
	}

	private async postCapabilities(): Promise<void> {
		await this.post({
			type: "capabilities",
			capabilities: this.capabilities.snapshot(),
		});
	}

	private enqueueSessionMutation<T>(
		operation: (generation: number) => Promise<T>,
		options: { requireIdle?: boolean } = {},
	): Promise<T> {
		const generation = this.workspaceGeneration;
		const requireIdle = options.requireIdle ?? true;
		this.sessionMutationPending += 1;
		return this.sessionMutations.enqueue(async () => {
			try {
				if (generation !== this.workspaceGeneration)
					throw new Error(
						"Workspace changed before the session operation completed.",
					);
				if (requireIdle) {
					assertSessionMutationIdle(
						this.streaming || this.state.isStreaming === true,
						this.state.isCompacting === true,
					);
				}
				return await operation(generation);
			} finally {
				this.sessionMutationPending -= 1;
			}
		});
	}

	private assertSessionMutationContext(
		client: PiRpcClient,
		generation: number,
		requireIdle = true,
	): void {
		assertSessionMutationAllowed(
			{
				clientIsRunning: client.isRunning,
				clientMatches: this.client === client,
				workspaceGenerationMatches: this.workspaceGeneration === generation,
				isStreaming: this.streaming || this.state.isStreaming === true,
				isCompacting: this.state.isCompacting === true,
			},
			requireIdle,
		);
	}

	/**
	 * Guards the session-replacement handlers (new/clone/fork) against a double
	 * submit: a second replacement enqueued behind an in-flight one runs against
	 * the already-replaced session and duplicates it.
	 *
	 * The assert runs before the handler enqueues its own mutation, so any
	 * positive count means another session operation is already in flight; the
	 * `> 1` form would let a second click through while the first is still
	 * running and create a second, unintended session.
	 */
	private assertNoSessionMutationPending(): void {
		if (this.sessionMutationPending > 0)
			throw new Error("A session operation is already in progress.");
	}

	private sessionIdentity(state: PiState): SessionIdentity {
		return {
			sessionId: state.sessionId,
			sessionFile: state.sessionFile,
		};
	}

	private async waitForSessionReplacement(
		client: PiRpcClient,
		generation: number,
		previous: SessionIdentity,
		expectedSessionFile?: string,
	): Promise<void> {
		const deadline = Date.now() + SESSION_REPLACEMENT_TIMEOUT_MS;
		const hadIdentity = Boolean(previous.sessionId || previous.sessionFile);
		while (true) {
			this.assertSessionMutationContext(client, generation);
			const next = parsePiState(await client.request({ type: "get_state" }));
			this.assertSessionMutationContext(client, generation);
			const expectedPathMatches =
				expectedSessionFile !== undefined &&
				next.sessionFile !== undefined &&
				path.resolve(next.sessionFile) === path.resolve(expectedSessionFile);
			const identityChanged =
				(previous.sessionId !== undefined &&
					next.sessionId !== undefined &&
					previous.sessionId !== next.sessionId) ||
				(previous.sessionFile !== undefined &&
					next.sessionFile !== undefined &&
					path.resolve(previous.sessionFile) !== path.resolve(next.sessionFile));
			// With no previous identity there is no baseline to compare against.
			// Without an expected file (new/clone/fork) any post-command state is
			// already terminal — including identity appearing from nothing, which is
			// exactly a fresh pi's first new session — so waiting could only end in a
			// false timeout. With one (switch), expectedPathMatches does the
			// verifying and must not be bypassed.
			const noIdentityToCompare =
				!hadIdentity && expectedSessionFile === undefined;
			if (expectedPathMatches || identityChanged || noIdentityToCompare) {
				this.state = next;
				return;
			}
			if (Date.now() >= deadline)
				throw new Error(
					expectedSessionFile
						? "Pi did not switch to the requested session."
						: "Pi did not create a replacement session.",
				);
			await new Promise<void>((resolve) => {
				setTimeout(resolve, SESSION_REPLACEMENT_POLL_MS);
			});
		}
	}

	private async ensureClient(): Promise<PiRpcClient> {
		if (this.startPromise) await this.startPromise;
		if (this.client?.isRunning) return this.client;
		await this.startClient(false);
		if (!this.client?.isRunning)
			throw new RuntimeUnavailableError("Pi runtime is unavailable.");
		return this.client;
	}

	private async startClient(force: boolean): Promise<void> {
		if (this.startPromise) return this.startPromise;
		if (!force && this.client?.isRunning) return;

		this.startPromise = this.doStartClient(force).finally(() => {
			this.startPromise = undefined;
		});
		return this.startPromise;
	}

	private async doStartClient(force: boolean): Promise<void> {
		if (this.disposed) return;
		const generation = this.workspaceGeneration;
		await this.post({
			type: "connection",
			phase: "starting",
			detail: force ? "Restarting pi..." : "Starting pi...",
		});

		if (!vscode.workspace.isTrusted) {
			await this.post({
				type: "bootstrap",
				phase: "no-workspace",
				detail: "Trust this workspace to let pi read, edit, and run project files.",
			});
			return;
		}

		const folder = await this.selectWorkspaceFolder();
		if (generation !== this.workspaceGeneration) return;
		if (!folder) {
			await this.post({
				type: "bootstrap",
				phase: "no-workspace",
				detail: "Open a workspace folder to start pi.",
			});
			return;
		}

		const configuration = vscode.workspace.getConfiguration("piAgentSidebar");
		const { binary, isDefault } = this.configuredBinary(configuration);
		const additionalArguments = configuration.get<string[]>(
			"additionalArguments",
			[],
		);
		this.validateAdditionalArguments(additionalArguments);

		const { launchBinary, probe, prependArgs } =
			await this.probeWithWindowsFallback(
				binary,
				isDefault,
				folder.uri.fsPath,
				force,
			);
		if (generation !== this.workspaceGeneration) return;
		this.output.appendLine(
			`[runtime] ${launchBinary} ${probe.version} in ${folder.uri.fsPath}`,
		);
		if (probe.warning) {
			this.output.appendLine(`[runtime] ${probe.warning}`);
			void vscode.window.showWarningMessage(probe.warning);
		}

		const previousClient = this.client;
		this.client = undefined;
		if (previousClient) await previousClient.stop();
		if (generation !== this.workspaceGeneration) return;

		const args = [...prependArgs, ...additionalArguments, "--mode", "rpc"];
		const sessionDirectory = this.configuredSessionDirectory(folder);
		if (sessionDirectory) args.push("--session-dir", sessionDirectory);
		if (configuration.get<boolean>("trustProjectResources", true))
			args.push("--approve");
		else args.push("--no-approve");

		if (configuration.get<boolean>("restoreSession", true)) {
			const lastSession = this.context.workspaceState.get<string>(
				this.sessionStorageKey(folder),
			);
			if (lastSession && (await fileExists(lastSession)))
				args.push("--session", lastSession);
		}
		if (generation !== this.workspaceGeneration) return;

		const client = new PiRpcClient({
			binary: launchBinary,
			args,
			cwd: folder.uri.fsPath,
			env: process.env,
		});
		this.client = client;
		// A different binary may accept a different command set, so nothing learned
		// from the previous process carries over.
		this.capabilities.reset();
		this.attachClientListeners(client);
		await client.start();
		if (generation !== this.workspaceGeneration) {
			if (this.client === client) this.client = undefined;
			await client.stop();
			return;
		}
		const autoRetry = configuration.get<boolean>("autoRetry", true);
		try {
			await client.request({ type: "set_auto_retry", enabled: autoRetry });
		} catch (error) {
			this.output.appendLine(`[runtime] set_auto_retry: ${toErrorMessage(error)}`);
		}
		await this.refreshSnapshot();
	}

	private attachClientListeners(client: PiRpcClient): void {
		client.onStderr((text) => this.output.append(text));
		client.onProtocolError((message) => {
			this.output.appendLine(`[protocol] ${message}`);
			void this.post({ type: "connection", phase: "error", detail: message });
		});
		client.onExit((exit) => {
			if (this.client !== client) return;
			this.streaming = false;
			this.output.appendLine(
				`[runtime] Pi exited with code ${String(exit.code)}, signal ${String(exit.signal)}.`,
			);
			void this.post({
				type: "connection",
				phase: "disconnected",
				detail: "Pi stopped. Restart the runtime to continue.",
			});
		});
		client.onEvent((event) => {
			if (this.client !== client) return;
			try {
				validateRpcEvent(event);
			} catch (error) {
				this.output.appendLine(`[protocol] ${toErrorMessage(error)}`);
				return;
			}
			if (event.type === "agent_start") this.streaming = true;
			if (event.type === "agent_settled") {
				this.streaming = false;
				void this.refreshSnapshot().catch((error: unknown) => {
					this.handleSnapshotError(error);
				});
			}
			if (event.type === "extension_ui_request") {
				void this.extensionUiController.handle(client, event).catch(
					(error: unknown) => {
						this.output.appendLine(`[extension-ui] ${toErrorMessage(error)}`);
					},
				);
				return;
			}
			void this.post({ type: "rpcEvent", event });
		});
	}


	private async notifyExtensionUiResponse(
		client: PiRpcClient,
		response: JsonRecord,
	): Promise<void> {
		if (this.client !== client || !client.isRunning) return;
		await client.notify(response);
	}
	private handleSnapshotError(error: unknown): void {
		const detail = `Unable to refresh the pi session: ${toErrorMessage(error)}`;
		this.output.appendLine(`[snapshot] ${detail}`);
		void this.post({ type: "connection", phase: "error", detail });
	}

	private async refreshSnapshot(): Promise<void> {
		const sequence = ++this.snapshotSequence;
		const client = this.client;
		const folder = this.workspaceFolder;
		if (!client?.isRunning || !folder) return;

		const [
			stateResult,
			messagesResult,
			statsResult,
			modelsResult,
			levelsResult,
			commandsResult,
		] = await Promise.allSettled([
			client.request({ type: "get_state" }),
			client.request({ type: "get_messages" }),
			client.request({ type: "get_session_stats" }),
			client.request({ type: "get_available_models" }),
			client.request({ type: "get_available_thinking_levels" }),
			client.request({ type: "get_commands" }),
		]);

		if (this.client !== client || sequence !== this.snapshotSequence) return;
		if (stateResult.status === "rejected") throw stateResult.reason;
		if (messagesResult.status === "rejected") throw messagesResult.reason;

		this.state = parsePiState(stateResult.value);
		const window = parseMessagesWindow(
			messagesResult.value,
			SNAPSHOT_MESSAGE_LIMIT,
		);
		const messages = window.messages;
		this.streaming = Boolean(this.state.isStreaming);
		this.models = this.parseOptionalSnapshot(
			"models",
			modelsResult,
			parseModelsResponse,
			[],
		);
		this.thinkingLevels = this.parseOptionalSnapshot(
			"thinking levels",
			levelsResult,
			parseThinkingLevelsResponse,
			["off"],
		);
		const stats = this.parseOptionalSnapshot<PiStats | undefined>(
			"session stats",
			statsResult,
			parsePiStats,
			undefined,
		);
		const commands = this.parseOptionalSnapshot(
			"commands",
			commandsResult,
			parseCommandsResponse,
			[],
		);

		if (this.state.sessionFile) {
			await this.context.workspaceState.update(
				this.sessionStorageKey(folder),
				this.state.sessionFile,
			);
		}

		await this.post({
			type: "snapshot",
			state: this.state,
			messages,
			// Reported rather than derived from `state.messageCount`: that number is
			// pi's own accounting, and this one has to describe what this snapshot left
			// out regardless of how pi counts.
			omittedMessageCount: window.omittedCount,
			// The window dropped the prompt the title is derived from; the webview
			// cannot see it and this host can.
			titleSeed: window.titleSeed,
			stats,
			models: this.models,
			thinkingLevels: this.thinkingLevels,
			commands,
			workspaceName: folder.name,
			capabilities: this.capabilities.snapshot(),
			// The webview formats timestamps in the reader's locale and corrects for
			// host/webview clock skew, which Remote SSH makes visible.
			timeContext: {
				locale: vscode.env.language,
				hostNowMs: Date.now(),
			},
		});
		await this.post({ type: "connection", phase: "ready" });
	}

	private parseOptionalSnapshot<T>(
		label: string,
		result: PromiseSettledResult<unknown>,
		parse: (value: unknown) => T,
		fallback: T,
	): T {
		if (result.status === "rejected") {
			this.output.appendLine(
				`[snapshot] ${label}: ${toErrorMessage(result.reason)}`,
			);
			return fallback;
		}
		try {
			return parse(result.value);
		} catch (error) {
			this.output.appendLine(`[snapshot] ${label}: ${toErrorMessage(error)}`);
			return fallback;
		}
	}

	private async respondToAction(
		actionId: string,
		operation: () => Promise<void>,
	): Promise<void> {
		try {
			await operation();
			await this.post({ type: "actionResult", actionId, ok: true });
		} catch (error) {
			if (error instanceof SessionMutationCancelledError) {
				this.output.appendLine(`[session] ${error.message}`);
				await this.post({
					type: "actionResult",
					actionId,
					ok: true,
					cancelled: true,
				});
				return;
			}
			await this.post({
				type: "actionResult",
				actionId,
				ok: false,
				error: toErrorMessage(error),
			});
		}
	}

	private async sendSessionList(): Promise<void> {
		const folder = await this.workspaceResources.requireWorkspaceFolder();
		const sessions = await listProjectSessions(
			folder.uri.fsPath,
			this.state.sessionFile,
			this.configuredSessionDirectory(folder),
		);
		await this.post({ type: "sessionList", sessions });
	}

	/**
	 * Re-reads pi's command list on demand.
	 *
	 * The snapshot copy can be stale: extensions, prompt templates, and skills
	 * are loaded (and reloaded) independently of the session events that trigger
	 * a snapshot refresh. A failure here is non-fatal — the panel keeps showing
	 * whatever the last snapshot carried.
	 */
	private async sendCommandList(): Promise<void> {
		const client = await this.ensureClient();
		try {
			const response = await client.request({ type: "get_commands" });
			await this.post({
				type: "commandList",
				commands: parseCommandsResponse(response),
			});
		} catch (error) {
			this.output.appendLine(`[commands] ${toErrorMessage(error)}`);
		}
	}

	/**
	 * Answers one `@` mention query.
	 *
	 * The request id travels back with the results so the webview can drop
	 * responses that a newer keystroke has already superseded — searches resolve
	 * out of order once a cold cache walk overlaps a warm one.
	 */
	private async sendWorkspaceFileList(
		requestId: number,
		query: string,
	): Promise<void> {
		if (!this.webviewReady) return;
		let entries: WorkspaceEntrySuggestion[] = [];
		try {
			entries = await this.workspaceFileSearch.search(query);
		} catch (error) {
			this.output.appendLine(`[mentions] ${toErrorMessage(error)}`);
		}
		await this.post({ type: "workspaceFileList", requestId, query, entries });
	}

	/**
	 * Answers one batch of transcript image paths.
	 *
	 * A path outside the allowed roots is left out of the reply instead of being
	 * reported as an error: a transcript can name anything, and a refused path is a
	 * normal outcome the webview renders as its alt text.
	 */
	private async sendResolvedMedia(
		requestId: number,
		sources: readonly string[],
	): Promise<void> {
		if (!this.webviewReady || !this.view) return;
		const webview = this.view.webview;
		const resolved: Array<{ source: string; uri: string }> = [];
		for (const source of sources) {
			try {
				const uri = await this.transcriptMedia.resolve(source);
				// Only the host can bridge to the file system: `asWebviewUri` maps a path
				// onto the origin the webview is allowed to load from.
				if (uri) {
					resolved.push({ source, uri: webview.asWebviewUri(uri).toString() });
				}
			} catch (error) {
				this.output.appendLine(`[media] ${source}: ${toErrorMessage(error)}`);
			}
		}
		// A hidden view refuses delivery, and the webview reads that as an answer it is
		// still waiting for — so `post` keeps the reply for the next reveal instead of
		// letting it drop with the image's source.
		await this.post({
			type: "mediaResolved",
			requestId,
			resolved,
		});
	}

	private async syncComposerReferences(): Promise<void> {
		if (!this.webviewReady) return;
		await this.post({
			type: "composerReferences",
			references: this.composerReferenceStore.summaries(),
			focusRequestId: this.pendingComposerFocusRequestId,
		});
	}

	private async removeComposerReference(
		id: unknown,
		revision: unknown,
	): Promise<void> {
		if (!this.composerReferenceStore.remove(id, revision)) return;
		await this.syncComposerReferences();
	}

	private async openComposerReference(id: string): Promise<void> {
		await this.composerReferenceStore.open(id);
	}

	private async pickAttachments(): Promise<void> {
		const folder = await this.workspaceResources.requireWorkspaceFolder();
		const selected = await vscode.window.showOpenDialog({
			defaultUri: folder.uri,
			canSelectFiles: true,
			canSelectFolders: false,
			canSelectMany: true,
			openLabel: "Attach to pi",
		});
		if (!selected) return;

		try {
			const uris = await this.workspaceResources.validateFiles(selected);
			this.attachmentStore.registerSelected(
				uris.map((uri) => {
					const mimeType = imageMimeTypeFromPath(uri.fsPath);
					return {
						filePath: uri.fsPath,
						label: path.basename(uri.fsPath) || uri.fsPath,
						kind: mimeType ? ("image" as const) : ("file" as const),
						mimeType,
					};
				}),
			);
			await this.syncAttachments();
		} catch (error) {
			void vscode.window.showWarningMessage(toErrorMessage(error));
		}
	}

	private async addResources(resources: string[]): Promise<void> {
		const uris = resources.map(parseDroppedResource);
		await this.registerComposerReferences(uris);
		await this.syncComposerReferences();
	}

	private async registerComposerReferences(
		uris: readonly vscode.Uri[],
	): Promise<void> {
		const resources = await this.workspaceResources.validateReferences(uris);
		this.composerReferenceStore.registerResources(resources);
	}

	private async syncAttachments(): Promise<void> {
		if (!this.webviewReady) return;
		await this.post({
			type: "attachments",
			attachments: this.attachmentStore.list(),
		});
	}

	private async selectWorkspaceFolder(): Promise<
		vscode.WorkspaceFolder | undefined
	> {
		const folders = vscode.workspace.workspaceFolders;
		if (!folders || folders.length === 0) return undefined;
		if (
			this.workspaceFolder &&
			folders.some(
				(folder) => folder.uri.toString() === this.workspaceFolder?.uri.toString(),
			)
		) {
			return this.workspaceFolder;
		}

		const savedUri = this.context.workspaceState.get<string>(
			"piAgentSidebar.workspaceFolder",
		);
		const saved = folders.find((folder) => folder.uri.toString() === savedUri);
		if (saved) {
			this.workspaceFolder = saved;
			return saved;
		}

		const selected =
			folders.length === 1
				? folders[0]
				: await vscode.window.showWorkspaceFolderPick({
						placeHolder:
							"Select the workspace folder pi can edit and run commands in",
					});
		if (selected) {
			this.workspaceFolder = selected;
			await this.context.workspaceState.update(
				"piAgentSidebar.workspaceFolder",
				selected.uri.toString(),
			);
		}
		return selected;
	}

	private configuredBinary(configuration: vscode.WorkspaceConfiguration): {
		binary: string;
		isDefault: boolean;
	} {
		const inspected = configuration.inspect<string>("binaryPath");
		const fallbackDefault = inspected?.defaultValue ?? "pi";
		const binary =
			(
				inspected?.workspaceFolderValue ??
				inspected?.workspaceValue ??
				inspected?.globalValue ??
				fallbackDefault
			).trim() || fallbackDefault;
		// What matters for the Windows fallback is whether the binary we are about
		// to run is still the default `pi`, not whether a value was written to
		// settings: explicitly setting `pi` (or an empty string) must not opt out.
		return { binary, isDefault: binary === fallbackDefault };
	}

	/**
	 * Probes the configured binary. On Windows, when the binary is still the
	 * default `pi` and cannot be run (npm ships it as a `.cmd` shim, which Node
	 * cannot spawn directly), this falls back to launching node.exe with the
	 * global pi entry script as its first argument.
	 */
	private async probeWithWindowsFallback(
		binary: string,
		isDefault: boolean,
		cwd: string,
		refreshFallback: boolean,
	): Promise<{
		launchBinary: string;
		probe: BinaryProbeResult;
		prependArgs: string[];
	}> {
		try {
			return {
				launchBinary: binary,
				probe: await probePiBinary(binary, cwd),
				prependArgs: [],
			};
		} catch (error) {
			if (process.platform !== "win32" || !isDefault) {
				throw new Error(
					`${toErrorMessage(error)} Configure piAgentSidebar.binaryPath.`,
				);
			}
			const launch = await resolveWindowsPiLaunch({
				refresh: refreshFallback,
			});
			if (!launch) {
				throw new Error(
					`${toErrorMessage(error)} Could not locate a node executable or a ` +
						`global ${PI_PACKAGE_NAME} install either. Run ` +
						`'npm install -g ${PI_PACKAGE_NAME}' or configure ` +
						"piAgentSidebar.binaryPath.",
				);
			}
			try {
				const probe = await probePiBinary(launch.binary, cwd, launch.prependArgs);
				this.output.appendLine(
					`[runtime] Windows fallback for '${binary}': ${launch.binary} ${launch.prependArgs.join(" ")}`,
				);
				return {
					launchBinary: launch.binary,
					probe,
					prependArgs: launch.prependArgs,
				};
			} catch (fallbackError) {
				throw new Error(
					`${toErrorMessage(error)} The Windows fallback failed too: ` +
						`${toErrorMessage(fallbackError)} Configure piAgentSidebar.binaryPath.`,
				);
			}
		}
	}

	private validateAdditionalArguments(args: string[]): void {
		for (const argument of args) {
			const key = argument.split("=")[0];
			if (key && RESERVED_ARGUMENTS.has(key)) {
				throw new Error(
					`Remove reserved argument '${argument}' from piAgentSidebar.additionalArguments.`,
				);
			}
		}
	}

	/**
	 * Opens a link from the transcript. Going through the host rather than
	 * letting VS Code's injected anchor handler do it is deliberate: that handler
	 * passes `fromWorkspace: true`, which makes the trusted-domain validator
	 * return early in a trusted workspace, so it never prompts. This path has no
	 * such flag and still gets validated.
	 */
	private async openExternal(href: string): Promise<void> {
		let uri: vscode.Uri;
		try {
			uri = vscode.Uri.parse(href, true);
		} catch {
			throw new Error("Invalid external link.");
		}
		if (uri.scheme !== "https" && uri.scheme !== "http")
			throw new Error("Only HTTP and HTTPS links can be opened.");
		await vscode.env.openExternal(uri);
	}

	private configuredSessionDirectory(
		folder: vscode.WorkspaceFolder,
	): string | undefined {
		const configured = vscode.workspace
			.getConfiguration("piAgentSidebar")
			.get<string>("sessionDirectory", "");
		return resolveSessionDirectory(folder.uri.fsPath, configured);
	}

	private sessionStorageKey(folder: vscode.WorkspaceFolder): string {
		return `piAgentSidebar.lastSession:${folder.uri.toString()}`;
	}

	private async post(message: HostToWebviewMessage): Promise<boolean> {
		if (message.type === "connection") this.updateStatusBar(message.phase);
		else if (message.type === "bootstrap" && message.phase === "no-workspace")
			this.updateStatusBar("no-workspace");
		else if (message.type === "snapshot") this.updateStatusBar("ready");
		if (!this.view) return false;
		const delivered = await this.view.webview.postMessage(message);
		if (!delivered) {
			// A hidden view refuses delivery; remember it so the next reveal resyncs,
			// and keep the answers the webview cannot ask for again.
			this.missedPostWhileHidden = true;
			if (isReplayableReply(message)) {
				const dropped = this.missedReplies.push(message);
				if (dropped) {
					this.output.appendLine(
						`[webview] Dropped a queued ${dropped.type}: more than ${MAX_MISSED_REPLIES} replies are waiting for a hidden view.`,
					);
				}
			}
		}
		return delivered;
	}

	private getHtml(webview: vscode.Webview): string {
		return createWebviewDocument(webview, this.context.extensionUri);
	}
}

async function fileExists(filePath: string): Promise<boolean> {
	try {
		await stat(filePath);
		return true;
	} catch {
		return false;
	}
}

function toErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function readExportedFilePath(result: unknown): string | undefined {
	if (!result || typeof result !== "object") return undefined;
	const exportedPath = (result as { path?: unknown }).path;
	return typeof exportedPath === "string" && exportedPath.length > 0
		? exportedPath
		: undefined;
}

/**
 * `{file}` becomes the exported path, quoted for the user's own shell: POSIX
 * uses single quotes (nothing inside them expands), Windows uses double quotes
 * and refuses paths that would break the quoting.
 */
function renderedShareCommand(
	shareCommand: string,
	exportedPath: string,
): string {
	let quotedPath: string;
	if (process.platform === "win32") {
		if (exportedPath.includes('"')) {
			throw new Error(
				`Cannot pass a path containing a double quote to the share command: ${exportedPath}`,
			);
		}
		quotedPath = `"${exportedPath}"`;
	} else {
		quotedPath = `'${exportedPath.replaceAll("'", `'\\''`)}'`;
	}
	return shareCommand.replaceAll("{file}", quotedPath);
}
