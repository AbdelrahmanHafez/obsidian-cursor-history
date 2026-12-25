import { EditorPosition, MarkdownView, Notice, Platform, Plugin, TFile, WorkspaceLeaf } from 'obsidian';
import { keymap } from '@codemirror/view';
import { EditorView, ViewUpdate } from '@codemirror/view';
import { Extension } from '@codemirror/state';
import { NavigationStack, HistoryEntry } from './navigation-stack';
import { HistoryPicker, HistoryPickerItem } from './history-picker';
import { shouldCreateNewEntry } from './selection-state';
import { ObsidianHotkey, resolveHotkeys } from './hotkeys';
import { isJumpTransaction, isOrdinaryTransaction } from './selection-events';

// --- Obsidian type augmentation for undocumented APIs ---

declare module 'obsidian' {
	interface App {
		hotkeyManager: {
			getHotkeys(id: string): ObsidianHotkey[] | undefined;
		};
	}
}

const DEFAULT_HOTKEYS: Record<string, ObsidianHotkey[]> = {
	'cursor-history:go-back': [{ modifiers: ['Ctrl', 'Mod'], key: 'ArrowLeft' }],
	'cursor-history:go-forward': [{ modifiers: ['Ctrl', 'Mod'], key: 'ArrowRight' }],
};

const LINK_SELECTOR = '.internal-link, .footnote-link, .cm-hmd-internal-link, .cm-link, .cm-footref';

// About half a second at 60 Hz
const MAX_SCROLL_CORRECTION_FRAMES = 30;

type NavigationDirection = 'back' | 'forward';

interface ClickedLink {
	view: MarkdownView;
	origin: HistoryEntry;
	userScrolled: boolean;
}

// --- Plugin ---

export default class CursorHistoryPlugin extends Plugin {
	private navStack = new NavigationStack();
	private currentState: HistoryEntry | null = null;
	private clickedLink: ClickedLink | null = null;
	private scrollCorrection: symbol | null = null;
	private isNavigating = false;
	private hotkeyExtension: Extension[] = [];
	private navigationQueue: Array<NavigationDirection | HistoryEntry> = [];
	private isProcessingNavigation = false;
	private navigationSequence = 0;
	private backHotkeys = DEFAULT_HOTKEYS['cursor-history:go-back'];
	private forwardHotkeys = DEFAULT_HOTKEYS['cursor-history:go-forward'];

	onload() {
		this.addCommand({
			id: 'go-back',
			name: 'Go back',
			callback: () => this.queueNavigation('back'),
		});

		this.addCommand({
			id: 'go-forward',
			name: 'Go forward',
			callback: () => this.queueNavigation('forward'),
		});

		this.addCommand({
			id: 'show-history',
			name: 'Show history',
			callback: () => this.showHistory(),
		});

		this.registerDomEvent(
			window,
			'keydown',
			(event) => this.handleRepeatedHotkey(event),
			{ capture: true }
		);

		this.trackClickedLinks();

		// Listen for pane switches
		this.registerEvent(
			this.app.workspace.on('active-leaf-change', () => {
				if (this.isNavigating) return;
				this.recordCurrentPosition();
			})
		);

		// Opening another file in the same pane does not change the active leaf
		this.registerEvent(
			this.app.workspace.on('file-open', () => {
				if (this.isNavigating) return;
				this.recordCurrentPosition();
			})
		);

		// Listen for cursor changes within editors via CM6
		this.registerEditorExtension(
			EditorView.updateListener.of((update: ViewUpdate) => {
				if (this.isNavigating) return;
				if (!update.selectionSet) return;

				// Obsidian does not annotate the selection change of a same-note link
				if (this.clickedLink && !update.transactions.some(isOrdinaryTransaction)) {
					this.recordFollowedLink();
					return;
				}

				const isJump = update.transactions.some(isJumpTransaction);

				this.recordCurrentPosition(isJump);
			})
		);

		// CM6 keymaps for key-repeat support
		this.registerEditorExtension(this.hotkeyExtension);
		this.app.workspace.onLayoutReady(() => {
			this.buildKeymap();
			this.recordCurrentPosition();
		});
		this.registerEvent(
			this.app.workspace.on('layout-change', () => this.buildKeymap())
		);
	}

	onunload() {
		this.scrollCorrection = null;
	}

	// A click only marks a possible origin. It enters the history when the link navigates.
	private trackClickedLinks(): void {
		for (const eventName of ['pointerdown', 'keydown'] as const) {
			this.registerDomEvent(
				document,
				eventName,
				() => {
					this.clickedLink = null;
					this.scrollCorrection = null;
				},
				{ capture: true }
			);
		}

		this.registerDomEvent(
			document,
			'wheel',
			() => {
				if (this.clickedLink) this.clickedLink.userScrolled = true;
				this.scrollCorrection = null;
			},
			{ capture: true, passive: true }
		);

		for (const eventName of ['click', 'auxclick'] as const) {
			this.registerDomEvent(
				document,
				eventName,
				(event) => { this.clickedLink = this.findClickedLink(event); },
				{ capture: true }
			);
		}

		// Same-note links in Reading view only scroll
		this.registerDomEvent(
			document,
			'scroll',
			(event) => {
				const link = this.clickedLink;
				if (this.isNavigating || !link || link.userScrolled) return;
				if (link.view.getMode() !== 'preview') return;
				if (link.view.contentEl.contains(event.target as Node)) this.recordFollowedLink();
			},
			{ capture: true, passive: true }
		);
	}

	private findClickedLink(event: MouseEvent): ClickedLink | null {
		const link = (event.target as HTMLElement).closest<HTMLElement>(LINK_SELECTOR);
		if (!link) return null;

		let clickedLink: ClickedLink | null = null;
		this.app.workspace.iterateAllLeaves(({ view }) => {
			if (!(view instanceof MarkdownView) || !view.containerEl.contains(link)) return;
			const origin = getLinkEntry(view, link);
			if (origin) clickedLink = { view, origin, userScrolled: false };
		});
		return clickedLink;
	}

	private buildKeymap(): void {
		this.backHotkeys = resolveHotkeys(
			this.app.hotkeyManager,
			'cursor-history:go-back',
			DEFAULT_HOTKEYS['cursor-history:go-back']
		);
		this.forwardHotkeys = resolveHotkeys(
			this.app.hotkeyManager,
			'cursor-history:go-forward',
			DEFAULT_HOTKEYS['cursor-history:go-forward']
		);

		const bindings: Array<{ key: string; run: () => boolean }> = [];

		for (const hk of this.backHotkeys) {
			bindings.push({
				key: [...hk.modifiers, hk.key].join('-'),
				run: () => { this.queueNavigation('back'); return true; },
			});
		}

		for (const hk of this.forwardHotkeys) {
			bindings.push({
				key: [...hk.modifiers, hk.key].join('-'),
				run: () => { this.queueNavigation('forward'); return true; },
			});
		}

		this.hotkeyExtension.length = 0;
		if (bindings.length > 0) {
			this.hotkeyExtension.push(keymap.of(bindings));
		}
		this.app.workspace.updateOptions();
	}

	private handleRepeatedHotkey(event: KeyboardEvent): void {
		if (!event.repeat) return;

		let direction: NavigationDirection | null = null;
		if (this.backHotkeys.some((hotkey) => matchesHotkey(event, hotkey))) {
			direction = 'back';
		} else if (this.forwardHotkeys.some((hotkey) => matchesHotkey(event, hotkey))) {
			direction = 'forward';
		}
		if (!direction) return;

		event.preventDefault();
		event.stopImmediatePropagation();
		this.queueNavigation(direction);
	}

	private async showHistory(): Promise<void> {
		this.recordPositionBeforeLeaving();
		const items = await this.getPickerItems();
		new HistoryPicker(this.app, items, (entry) => this.queueNavigation(entry)).open();
	}

	private async getPickerItems(): Promise<HistoryPickerItem[]> {
		const entries = [...this.navStack.getEntries()].reverse();
		const filePaths = [...new Set(entries.map(({ filePath }) => filePath))];
		const linesByPath = new Map(await Promise.all(
			filePaths.map(async (filePath) => [filePath, await this.readLines(filePath)] as const)
		));

		return entries.flatMap((entry) => {
			const lines = linesByPath.get(entry.filePath);
			if (!lines) return [];
			return [{ entry, preview: lines[entry.selection.startLine]?.trim() ?? '' }];
		});
	}

	private async readLines(filePath: string): Promise<string[] | null> {
		const file = this.getFile(filePath);
		if (!file) return null;

		try {
			return (await this.app.vault.cachedRead(file)).split('\n');
		} catch {
			// The note can disappear from disk before Obsidian notices
			return null;
		}
	}

	private queueNavigation(target: NavigationDirection | HistoryEntry): void {
		this.navigationQueue.push(target);
		void this.processNavigationQueue();
	}

	private async processNavigationQueue(): Promise<void> {
		if (this.isProcessingNavigation) return;
		this.isProcessingNavigation = true;

		try {
			let target = this.navigationQueue.shift();
			while (target) {
				try {
					if (target === 'back') {
						await this.goBack();
					} else if (target === 'forward') {
						await this.goForward();
					} else {
						await this.goTo(target);
					}
				} catch (error) {
					console.error('Cursor History navigation failed', error);
				}
				target = this.navigationQueue.shift();
			}
		} finally {
			this.isProcessingNavigation = false;
		}
	}

	private recordCurrentPosition(isJump = false): void {
		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (this.clickedLink && !isShowingOrigin(view, this.clickedLink)) {
			this.recordFollowedLink();
			return;
		}

		const entry = getEntry(view);
		if (entry) this.record(entry, isJump);
	}

	private recordFollowedLink(): void {
		if (this.clickedLink) this.record(this.clickedLink.origin);
		this.clickedLink = null;
		this.recordCurrentPosition(true);
	}

	private record(entry: HistoryEntry, isJump = false): void {
		if (shouldCreateNewEntry(this.currentState, entry, isJump)) {
			this.navStack.push(entry);
		} else {
			this.navStack.replaceCurrent(entry);
		}

		this.currentState = entry;
	}

	private recordPositionBeforeLeaving(): void {
		const current = getEntry(this.app.workspace.getActiveViewOfType(MarkdownView));
		if (!current) return;

		if (current.filePath === this.currentState?.filePath) {
			const isReading = current.scroll !== undefined;
			const wasReading = this.currentState.scroll !== undefined;
			// Changing the view mode is not a navigation
			if (isReading !== wasReading) return;
			// The restored scroll position may not be applied yet
			if (isReading && this.isNavigating) return;
		}

		this.record(current);
	}

	private async goBack(): Promise<void> {
		this.recordPositionBeforeLeaving();

		const entry = this.navStack.goBack();
		if (entry) await this.navigateTo(entry);
	}

	private async goForward(): Promise<void> {
		this.recordPositionBeforeLeaving();

		const entry = this.navStack.goForward();
		if (entry) await this.navigateTo(entry);
	}

	private async goTo(target: HistoryEntry): Promise<void> {
		if (!this.getFile(target.filePath)) {
			new Notice('This note no longer exists.');
			return;
		}

		const entry = this.navStack.goTo(target);
		if (entry) await this.navigateTo(entry);
	}

	private async navigateTo(entry: HistoryEntry): Promise<void> {
		const navigationSequence = ++this.navigationSequence;
		this.isNavigating = true;

		try {
			const file = this.getFile(entry.filePath);
			if (!file) return;

			const leaf = await this.openInLeaf(file);
			this.currentState = entry;

			const view = this.app.workspace.getActiveViewOfType(MarkdownView);
			if (view?.leaf === leaf && view.file?.path === entry.filePath) {
				if (view.getMode() === 'preview') {
					this.restoreReadingPosition(view, entry);
				} else {
					restoreSelection(view, entry);
				}
			} else {
				// The user moved elsewhere while the note was opening
				this.recordCurrentPosition();
			}
		} finally {
			window.setTimeout(() => {
				if (navigationSequence === this.navigationSequence) {
					this.isNavigating = false;
				}
			}, 100);
		}
	}

	private restoreReadingPosition(view: MarkdownView, entry: HistoryEntry): void {
		const scroll = entry.scroll ?? entry.selection.startLine;
		// Unlike previewMode.applyScroll, this waits until the note is rendered
		view.setEphemeralState({ scroll, focus: true });

		// Obsidian estimates the height of sections it has not shown yet, so the first
		// scroll can land short. Apply it again until the layout settles.
		const correction = Symbol('scroll correction');
		this.scrollCorrection = correction;

		const correctScroll = (framesLeft: number) => {
			if (this.scrollCorrection !== correction) return;
			const isStillReading = this.app.workspace.getActiveViewOfType(MarkdownView) === view
				&& view.file?.path === entry.filePath
				&& view.getMode() === 'preview';
			if (!isStillReading || view.previewMode.getScroll() === scroll) return;

			view.previewMode.applyScroll(scroll);
			if (framesLeft > 1) window.requestAnimationFrame(() => correctScroll(framesLeft - 1));
		};
		window.requestAnimationFrame(() => correctScroll(MAX_SCROLL_CORRECTION_FRAMES));
	}

	private getFile(filePath: string): TFile | null {
		const file = this.app.vault.getAbstractFileByPath(filePath);
		return file instanceof TFile ? file : null;
	}

	private async openInLeaf(file: TFile): Promise<WorkspaceLeaf> {
		const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (activeView?.file?.path === file.path) return activeView.leaf;

		const leaf = this.app.workspace.getLeaf(false);
		await leaf.openFile(file);
		return leaf;
	}
}

function isShowingOrigin(view: MarkdownView | null, link: ClickedLink): boolean {
	return view === link.view && view.file?.path === link.origin.filePath;
}

function getLinkEntry(view: MarkdownView, link: HTMLElement): HistoryEntry | null {
	if (!view.file || view.getMode() === 'preview') return getEntry(view);

	const editorView = EditorView.findFromDOM(view.contentEl);
	if (!editorView?.contentDOM.contains(link)) return null;

	const position = view.editor.offsetToPos(editorView.posAtDOM(link));
	return createEntry(view.file, position);
}

function getEntry(view: MarkdownView | null): HistoryEntry | null {
	if (!view?.file) return null;

	if (view.getMode() === 'preview') {
		// Obsidian returns null until the note is rendered
		const scroll = view.previewMode.getScroll() ?? 0;
		return { ...createEntry(view.file, { line: Math.floor(scroll), ch: 0 }), scroll };
	}

	return createEntry(view.file, view.editor.getCursor('from'), view.editor.getCursor('to'));
}

function createEntry(file: TFile, from: EditorPosition, to = from): HistoryEntry {
	return {
		filePath: file.path,
		selection: {
			startLine: from.line,
			startCol: from.ch,
			endLine: to.line,
			endCol: to.ch,
		},
	};
}

function restoreSelection(view: MarkdownView, { selection }: HistoryEntry): void {
	const from = { line: selection.startLine, ch: selection.startCol };
	const to = { line: selection.endLine, ch: selection.endCol };

	view.editor.setSelection(from, to);
	view.editor.scrollIntoView({ from, to }, true);
	view.editor.focus();
}

function matchesHotkey(event: KeyboardEvent, hotkey: ObsidianHotkey): boolean {
	const modifiers = new Set(hotkey.modifiers);
	const modIsControl = modifiers.has('Mod') && !Platform.isMacOS;
	const modIsMeta = modifiers.has('Mod') && Platform.isMacOS;

	return event.key.toLowerCase() === hotkey.key.toLowerCase()
		&& event.altKey === modifiers.has('Alt')
		&& event.ctrlKey === (modifiers.has('Ctrl') || modIsControl)
		&& event.metaKey === (modifiers.has('Meta') || modIsMeta)
		&& event.shiftKey === modifiers.has('Shift');
}
