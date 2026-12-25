import * as assert from 'node:assert/strict';
import * as codeMirrorState from '@codemirror/state';
import { buildSync } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';

describe('Cursor History plugin lifecycle', () => {
	it('remembers the initial note and every file opened in the same leaf', () => {
		// Arrange
		const { openFile, plugin, triggerLayoutReady } = createTestContext();

		// Act
		triggerLayoutReady();
		openFile('Projects/Aurora Launch.md');
		openFile('Reviews/Friday Review.md');
		openFile('Research/Interview Notes.md');

		// Assert
		assert.deepEqual(
			[
				plugin.navStack.goBack()?.filePath ?? null,
				plugin.navStack.goBack()?.filePath ?? null,
				plugin.navStack.goBack()?.filePath ?? null,
				plugin.navStack.goBack()?.filePath ?? null,
			],
			[
				'Reviews/Friday Review.md',
				'Projects/Aurora Launch.md',
				'00 Start Here.md',
				null,
			]
		);
		assert.deepEqual(
			[
				plugin.navStack.goForward()?.filePath ?? null,
				plugin.navStack.goForward()?.filePath ?? null,
				plugin.navStack.goForward()?.filePath ?? null,
				plugin.navStack.goForward()?.filePath ?? null,
			],
			[
				'Projects/Aurora Launch.md',
				'Reviews/Friday Review.md',
				'Research/Interview Notes.md',
				null,
			]
		);
	});

	it('does not record file-open events caused by history navigation', () => {
		// Arrange
		const { openFile, plugin, triggerLayoutReady } = createTestContext();
		triggerLayoutReady();

		// Act
		plugin.isNavigating = true;
		openFile('Projects/Aurora Launch.md');
		plugin.isNavigating = false;

		// Assert
		assert.equal(plugin.navStack.goBack(), null);
	});

	it('queues repeated shortcuts and visits every history entry in order', async () => {
		// Arrange
		const {
			finishNextNavigation,
			getActiveFilePath,
			getPendingNavigationCount,
			openFile,
			runCommand,
			triggerLayoutReady,
		} = createTestContext({ deferNavigation: true });
		triggerLayoutReady();
		openFile('Projects/Aurora Launch.md');
		openFile('Reviews/Friday Review.md');
		openFile('Research/Interview Notes.md');

		// Act
		runCommand('go-back');
		runCommand('go-back');
		runCommand('go-back');

		// Assert
		assert.equal(getPendingNavigationCount(), 1);
		await finishNextNavigation();
		assert.equal(getActiveFilePath(), 'Reviews/Friday Review.md');
		assert.equal(getPendingNavigationCount(), 1);
		await finishNextNavigation();
		assert.equal(getActiveFilePath(), 'Projects/Aurora Launch.md');
		assert.equal(getPendingNavigationCount(), 1);
		await finishNextNavigation();
		assert.equal(getActiveFilePath(), '00 Start Here.md');

		runCommand('go-forward');
		runCommand('go-forward');
		runCommand('go-forward');

		assert.equal(getPendingNavigationCount(), 1);
		await finishNextNavigation();
		assert.equal(getActiveFilePath(), 'Projects/Aurora Launch.md');
		assert.equal(getPendingNavigationCount(), 1);
		await finishNextNavigation();
		assert.equal(getActiveFilePath(), 'Reviews/Friday Review.md');
		assert.equal(getPendingNavigationCount(), 1);
		await finishNextNavigation();
		assert.equal(getActiveFilePath(), 'Research/Interview Notes.md');
	});

	it('keeps handling held shortcut repeats after the editor is replaced', async () => {
		// Arrange
		const {
			dispatchKeydown,
			finishNextNavigation,
			getActiveFilePath,
			getPendingNavigationCount,
			openFile,
			runCommand,
			triggerLayoutReady,
		} = createTestContext({ deferNavigation: true });
		triggerLayoutReady();
		openFile('Projects/Aurora Launch.md');
		openFile('Reviews/Friday Review.md');
		openFile('Research/Interview Notes.md');

		// Act
		runCommand('go-back');
		await finishNextNavigation();
		const firstBackRepeat = dispatchKeydown({
			ctrlKey: true,
			key: 'ArrowLeft',
			metaKey: true,
			repeat: true,
		});
		dispatchKeydown({
			ctrlKey: true,
			key: 'ArrowLeft',
			metaKey: true,
			repeat: true,
		});

		// Assert
		assert.deepEqual(firstBackRepeat, {
			defaultPrevented: true,
			immediatePropagationStopped: true,
		});
		assert.equal(getPendingNavigationCount(), 1);
		await finishNextNavigation();
		assert.equal(getActiveFilePath(), 'Projects/Aurora Launch.md');
		assert.equal(getPendingNavigationCount(), 1);
		await finishNextNavigation();
		assert.equal(getActiveFilePath(), '00 Start Here.md');

		runCommand('go-forward');
		await finishNextNavigation();
		dispatchKeydown({
			ctrlKey: true,
			key: 'ArrowRight',
			metaKey: true,
			repeat: true,
		});
		dispatchKeydown({
			ctrlKey: true,
			key: 'ArrowRight',
			metaKey: true,
			repeat: true,
		});
		assert.equal(getPendingNavigationCount(), 1);
		await finishNextNavigation();
		assert.equal(getActiveFilePath(), 'Reviews/Friday Review.md');
		assert.equal(getPendingNavigationCount(), 1);
		await finishNextNavigation();
		assert.equal(getActiveFilePath(), 'Research/Interview Notes.md');
	});

	it('restores editor focus after navigating to a history entry', async () => {
		// Arrange
		const {
			finishNextNavigation,
			isEditorFocused,
			openFile,
			runCommand,
			triggerLayoutReady,
		} = createTestContext({ deferNavigation: true });
		triggerLayoutReady();
		openFile('Projects/Aurora Launch.md');

		// Act
		runCommand('go-back');
		await finishNextNavigation();

		// Assert
		assert.equal(isEditorFocused(), true);
	});

	it('moves within the current note without reopening it', async () => {
		// Arrange
		const { getOpenedFilePaths, getPane, moveCursor, runCommand, triggerLayoutReady } =
			createTestContext();
		const pane = getPane();
		triggerLayoutReady();
		moveCursor(40);

		// Act
		await runCommand('go-back');
		const lineAfterBack = pane.line;
		await runCommand('go-forward');

		// Assert
		assert.equal(lineAfterBack, 0);
		assert.equal(pane.line, 40);
		assert.deepEqual(getOpenedFilePaths(), []);
	});

	for (const { description, otherPaneFile } of [
		{ description: 'another note', otherPaneFile: 'Reviews/Friday Review.md' },
		{ description: 'the same note', otherPaneFile: '00 Start Here.md' },
	]) {
		it(`leaves a pane with ${description} alone when the user switches to it during navigation`, async () => {
			// Arrange
			const { finishNextNavigation, getPane, openFile, runCommand, switchToNewPane, triggerLayoutReady } =
				createTestContext({ deferNavigation: true });
			triggerLayoutReady();
			openFile('Projects/Aurora Launch.md');
			await runCommand('go-back');

			// Act
			const otherPane = switchToNewPane({ filePath: otherPaneFile, line: 90 });
			await finishNextNavigation();

			// Assert
			assert.equal(getPane(), otherPane);
			assert.equal(otherPane.file.path, otherPaneFile);
			assert.equal(otherPane.line, 90);
			assert.equal(otherPane.focusCount, 0);
			assert.equal(otherPane.scrollCount, 0);
		});
	}

	it('goes back to the interrupted destination after the user switches panes', async () => {
		// Arrange
		const { finishNextNavigation, openFile, runCommand, switchToNewPane, triggerLayoutReady } =
			createTestContext({ deferNavigation: true });
		triggerLayoutReady();
		openFile('Projects/Aurora Launch.md');
		await runCommand('go-back');
		const otherPane = switchToNewPane({ filePath: '00 Start Here.md', line: 90 });
		await finishNextNavigation();

		// Act
		await runCommand('go-back');

		// Assert
		assert.equal(otherPane.file.path, '00 Start Here.md');
		assert.equal(otherPane.line, 0);
	});

	it('returns to a link followed away from the cursor in the editor', async () => {
		// Arrange
		const { clickLink, getPane, openFile, runCommand, triggerLayoutReady } = createTestContext();
		const pane = getPane();
		triggerLayoutReady();

		// Act
		clickLink({ line: 40, ch: 5 });
		openFile('Projects/Aurora Launch.md');
		await runCommand('go-back');

		// Assert
		assert.equal(pane.file.path, '00 Start Here.md');
		assert.deepEqual([pane.line, pane.ch], [40, 5]);
		await runCommand('go-back');
		assert.equal(pane.line, 0);
		await runCommand('go-forward');
		await runCommand('go-forward');
		assert.equal(pane.file.path, 'Projects/Aurora Launch.md');
	});

	it('returns to a link that jumps to a nearby heading in the same note', async () => {
		// Arrange
		const { clickLink, getPane, jumpToLine, runCommand, triggerLayoutReady } = createTestContext();
		const pane = getPane();
		triggerLayoutReady();

		// Act
		clickLink({ line: 40, ch: 5 });
		jumpToLine(45);
		await runCommand('go-back');

		// Assert
		assert.deepEqual([pane.line, pane.ch], [40, 5]);
		await runCommand('go-forward');
		assert.equal(pane.line, 45);
	});

	it('returns to a link followed in a pane that was not active', async () => {
		// Arrange
		const { clickLink, openFile, runCommand, switchToNewPane, triggerLayoutReady, triggerPaneSwitch } =
			createTestContext();
		triggerLayoutReady();
		const pane = switchToNewPane({ filePath: 'Reviews/Friday Review.md', line: 3, notify: false });

		// Act
		clickLink({ line: 40, ch: 5 });
		triggerPaneSwitch();
		openFile('Projects/Aurora Launch.md');
		await runCommand('go-back');

		// Assert
		assert.equal(pane.file.path, 'Reviews/Friday Review.md');
		assert.deepEqual([pane.line, pane.ch], [40, 5]);
		await runCommand('go-back');
		assert.equal(pane.line, 3);
	});

	it('restores the reading position after following a link to another note', async () => {
		// Arrange
		const { clickLink, getPane, openFile, runCommand, triggerLayoutReady } =
			createTestContext({ mode: 'preview' });
		const pane = getPane();
		triggerLayoutReady();
		pane.scroll = 21;

		// Act
		clickLink({ className: 'internal-link' });
		openFile('Projects/Aurora Launch.md');
		pane.scroll = 12;
		await runCommand('go-back');

		// Assert
		assert.equal(pane.file.path, '00 Start Here.md');
		assert.equal(pane.scroll, 21);
		await runCommand('go-forward');
		assert.equal(pane.file.path, 'Projects/Aurora Launch.md');
		assert.equal(pane.scroll, 12);
	});

	for (const { className, target } of [
		{ className: 'internal-link', target: 36 },
		{ className: 'footnote-link', target: 185.025 },
	]) {
		it(`restores the reading position after following a same-note ${className}`, async () => {
			// Arrange
			const { clickLink, getPane, runCommand, scrollTo, triggerLayoutReady } =
				createTestContext({ mode: 'preview' });
			const pane = getPane();
			triggerLayoutReady();
			pane.scroll = 21;

			// Act
			clickLink({ className });
			scrollTo(target);
			await runCommand('go-back');

			// Assert
			assert.equal(pane.scroll, 21);
			await runCommand('go-forward');
			assert.equal(pane.scroll, target);
		});
	}

	it('remembers a followed link when the trackpad still scrolls after the click', async () => {
		// Arrange
		const { clickLink, dispatchDomEvent, getPane, openFile, runCommand, triggerLayoutReady } =
			createTestContext();
		const pane = getPane();
		triggerLayoutReady();

		// Act
		clickLink({ line: 40, ch: 5 });
		dispatchDomEvent('wheel');
		openFile('Projects/Aurora Launch.md');
		await runCommand('go-back');

		// Assert
		assert.deepEqual([pane.line, pane.ch], [40, 5]);
	});

	for (const input of ['keydown', 'pointerdown']) {
		it(`forgets a link that did not navigate after the next ${input}`, async () => {
			// Arrange
			const { clickLink, dispatchDomEvent, getPane, openFile, runCommand, triggerLayoutReady } =
				createTestContext();
			const pane = getPane();
			triggerLayoutReady();

			// Act
			clickLink({ line: 40, ch: 5 });
			dispatchDomEvent(input);
			openFile('Projects/Aurora Launch.md');
			await runCommand('go-back');

			// Assert
			assert.equal(pane.file.path, '00 Start Here.md');
			assert.equal(pane.line, 0);
		});
	}

	for (const { description, className } of [
		{ description: 'clicking plain text', className: 'paragraph' },
		{ description: 'clicking a link that did not navigate', className: 'internal-link' },
	]) {
		it(`keeps forward history after ${description} and scrolling in Reading view`, async () => {
			// Arrange
			const {
				clickLink,
				dispatchDomEvent,
				finishCooldown,
				getPane,
				openFile,
				runCommand,
				scrollTo,
				triggerLayoutReady,
			} = createTestContext({ mode: 'preview' });
			const pane = getPane();
			triggerLayoutReady();
			openFile('Projects/Aurora Launch.md');
			await runCommand('go-back');
			finishCooldown();

			// Act
			clickLink({ className });
			dispatchDomEvent('wheel');
			scrollTo(60);
			await runCommand('go-forward');

			// Assert
			assert.equal(pane.file.path, 'Projects/Aurora Launch.md');
		});
	}

	it('keeps forward history after switching between editing and Reading view', async () => {
		// Arrange
		const { getPane, moveCursor, openFile, runCommand, triggerLayoutReady } = createTestContext();
		const pane = getPane();
		triggerLayoutReady();
		moveCursor(80);
		openFile('Projects/Aurora Launch.md');
		await runCommand('go-back');

		// Act
		pane.mode = 'preview';
		pane.scroll = 40;
		await runCommand('go-forward');

		// Assert
		assert.equal(pane.file.path, 'Projects/Aurora Launch.md');
	});

	function createTestContext({
		deferNavigation = false,
		mode = 'source',
	}: { deferNavigation?: boolean; mode?: 'preview' | 'source' } = {}) {
		const eventCallbacks = new Map<string, Array<() => void>>();
		const domEventCallbacks = new Map<string, Array<(event: object) => void>>();
		const layoutReadyCallbacks: Array<() => void> = [];
		const updateListeners: Array<(update: object) => void> = [];
		const commands = new Map<string, { callback: () => void }>();
		const pendingNavigations: Array<{
			file: MockTFile;
			resolve: () => void;
		}> = [];
		const openedFilePaths: string[] = [];
		const panes: MockMarkdownView[] = [];
		const timers: Array<() => void> = [];

		class MockTFile {
			path: string;

			constructor(path: string) {
				this.path = path;
			}
		}

		class MockMarkdownView {
			file: MockTFile;
			line: number;
			ch = 0;
			mode = mode;
			scroll = 0;
			focused = true;
			focusCount = 0;
			scrollCount = 0;
			editor = {
				focus: () => {
					this.focused = true;
					this.focusCount++;
				},
				getCursor: () => ({ line: this.line, ch: this.ch }),
				offsetToPos: (offset: number) => ({
					line: Math.floor(offset / 1000),
					ch: offset % 1000,
				}),
				scrollIntoView: () => {
					this.scrollCount++;
				},
				setSelection: (from: { line: number; ch: number }) => {
					this.line = from.line;
					this.ch = from.ch;
				},
			};
			previewMode = { getScroll: () => this.scroll };
			containerEl = { contains: (element: MockElement) => element.pane === this };
			contentEl = this.containerEl;
			leaf = {
				view: this,
				openFile: async (file: MockTFile) => {
					openedFilePaths.push(file.path);
					if (deferNavigation) {
						await new Promise<void>((resolve) => {
							pendingNavigations.push({ file, resolve });
						});
					}
					this.file = file;
					this.focused = false;
				},
			};

			constructor({ filePath, line = 0 }: { filePath: string; line?: number }) {
				this.file = new MockTFile(filePath);
				this.line = line;
				panes.push(this);
			}

			getMode() {
				return this.mode;
			}

			setEphemeralState({ scroll }: { scroll: number }) {
				this.scroll = scroll;
			}
		}

		class MockElement {
			pane = activeView;
			className: string;
			offset: number;

			constructor({ className, offset }: { className: string; offset: number }) {
				this.className = className;
				this.offset = offset;
			}

			closest(selector: string) {
				return selector.split(', ').includes(`.${this.className}`) ? this : null;
			}
		}

		class MockPlugin {
			app: typeof app;

			constructor(appInstance: typeof app) {
				this.app = appInstance;
			}

			addCommand(command: { id: string; callback: () => void }) {
				commands.set(command.id, command);
			}

			registerEvent() {}

			registerDomEvent(
				_target: Window,
				eventName: string,
				callback: (event: object) => void
			) {
				const callbacks = domEventCallbacks.get(eventName) ?? [];
				callbacks.push(callback);
				domEventCallbacks.set(eventName, callbacks);
			}

			registerEditorExtension(extension: unknown) {
				if (typeof extension === 'function') {
					updateListeners.push(extension as (update: object) => void);
				}
			}
		}

		let activeView = new MockMarkdownView({ filePath: '00 Start Here.md' });
		const workspace = {
			getActiveViewOfType() {
				return activeView;
			},
			getLeaf() {
				return activeView.leaf;
			},
			iterateAllLeaves(callback: (leaf: object) => void) {
				for (const pane of panes) callback(pane.leaf);
			},
			on(eventName: string, callback: () => void) {
				const callbacks = eventCallbacks.get(eventName) ?? [];
				callbacks.push(callback);
				eventCallbacks.set(eventName, callbacks);
				return { eventName, callback };
			},
			onLayoutReady(callback: () => void) {
				layoutReadyCallbacks.push(callback);
			},
			updateOptions() {},
		};
		const app = {
			hotkeyManager: {
				getHotkeys() {
					return undefined;
				},
			},
			vault: {
				getAbstractFileByPath(filePath: string) {
					return new MockTFile(filePath);
				},
			},
			workspace,
		};
		const bundle = buildSync({
			bundle: true,
			entryPoints: [fileURLToPath(new URL('../src/main.ts', import.meta.url))],
			external: ['obsidian', '@codemirror/state', '@codemirror/view'],
			format: 'cjs',
			platform: 'node',
			target: 'node22',
			write: false,
		}).outputFiles[0].text;
		const module = { exports: {} as Record<string, unknown> };
		runInNewContext(bundle, {
			clearTimeout,
			console,
			module,
			exports: module.exports,
			require(moduleName: string) {
				if (moduleName === 'obsidian') {
					return {
						MarkdownView: MockMarkdownView,
						Platform: { isMacOS: true },
						Plugin: MockPlugin,
						TFile: MockTFile,
					};
				}
				if (moduleName === '@codemirror/state') return codeMirrorState;
				if (moduleName === '@codemirror/view') {
					return {
						EditorView: {
							findFromDOM: (contentEl: object) => ({
								contentDOM: contentEl,
								posAtDOM: (element: MockElement) => element.offset,
							}),
							updateListener: { of: (listener: unknown) => listener },
						},
						keymap: { of: () => [] },
					};
				}
				throw new Error(`Unexpected runtime import: ${moduleName}`);
			},
			setTimeout,
			document: {},
			window: { setTimeout: (callback: () => void) => timers.push(callback) },
		});
		const PluginClass = module.exports.default as new (
			appInstance: typeof app
		) => {
			isNavigating: boolean;
			navStack: {
				goBack(): { filePath: string } | null;
				goForward(): { filePath: string } | null;
			};
			onload(): void;
		};
		const plugin = new PluginClass(app);
		plugin.onload();

		return {
			clickLink({
				ch = 0,
				className = 'cm-hmd-internal-link',
				line = 0,
			}: { ch?: number; className?: string; line?: number }) {
				const target = new MockElement({ className, offset: line * 1000 + ch });
				dispatchDomEvent('pointerdown', { target });
				dispatchDomEvent('click', { target });
			},
			dispatchDomEvent,
			dispatchKeydown({
				ctrlKey = false,
				key,
				metaKey = false,
				repeat = false,
			}: {
				ctrlKey?: boolean;
				key: string;
				metaKey?: boolean;
				repeat?: boolean;
			}) {
				let defaultPrevented = false;
				let immediatePropagationStopped = false;
				const event = {
					altKey: false,
					ctrlKey,
					get defaultPrevented() {
						return defaultPrevented;
					},
					key,
					metaKey,
					preventDefault() {
						defaultPrevented = true;
					},
					repeat,
					shiftKey: false,
					stopImmediatePropagation() {
						immediatePropagationStopped = true;
					},
				} as KeyboardEvent;
				dispatchDomEvent('keydown', event);
				return { defaultPrevented, immediatePropagationStopped };
			},
			finishCooldown() {
				for (const callback of timers.splice(0)) callback();
			},
			async finishNextNavigation() {
				const pending = pendingNavigations.shift();
				assert.ok(pending, 'expected a pending navigation');
				pending.resolve();
				await settle();
			},
			getActiveFilePath() {
				return activeView.file.path;
			},
			getPendingNavigationCount() {
				return pendingNavigations.length;
			},
			getOpenedFilePaths() {
				return openedFilePaths;
			},
			getPane() {
				return activeView;
			},
			isEditorFocused() {
				return activeView.focused;
			},
			jumpToLine(line: number) {
				selectLine({ line });
			},
			moveCursor(line: number) {
				selectLine({ line, userEvent: 'select.pointer' });
			},
			openFile(filePath: string) {
				activeView.line += 20;
				activeView.file = new MockTFile(filePath);
				triggerWorkspaceEvent('file-open');
			},
			plugin,
			runCommand(commandId: string) {
				const command = commands.get(commandId);
				assert.ok(command, `expected command ${commandId}`);
				command.callback();
				return settle();
			},
			scrollTo(scroll: number) {
				activeView.scroll = scroll;
				dispatchDomEvent('scroll', { target: new MockElement({ className: 'preview', offset: 0 }) });
			},
			switchToNewPane({
				notify = true,
				...options
			}: { filePath: string; line: number; notify?: boolean }) {
				activeView = new MockMarkdownView(options);
				if (notify) triggerWorkspaceEvent('active-leaf-change');
				return activeView;
			},
			triggerPaneSwitch() {
				triggerWorkspaceEvent('active-leaf-change');
			},
			triggerLayoutReady() {
				for (const callback of layoutReadyCallbacks) callback();
			},
		};

		function dispatchDomEvent(eventName: string, event: object = {}) {
			for (const callback of domEventCallbacks.get(eventName) ?? []) callback(event);
		}

		function selectLine({ line, userEvent }: { line: number; userEvent?: string }) {
			activeView.line = line;
			activeView.ch = 0;
			const transaction = codeMirrorState.EditorState.create().update({
				selection: { anchor: 0 },
				userEvent,
			});
			for (const listener of updateListeners) {
				listener({ selectionSet: true, transactions: [transaction] });
			}
		}

		function triggerWorkspaceEvent(eventName: string) {
			for (const callback of eventCallbacks.get(eventName) ?? []) callback();
		}

		function settle() {
			return new Promise<void>((resolve) => setTimeout(resolve, 0));
		}
	}
});
