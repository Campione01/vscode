/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import type { BrowserWindow } from 'electron';
import { EventEmitter } from 'events';
import { Emitter } from '../../../../base/common/event.js';
import { Disposable, DisposableStore, IDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { ConfigurationTarget, IConfigurationChangeEvent, IConfigurationService } from '../../../configuration/common/configuration.js';
import { TestConfigurationService } from '../../../configuration/test/common/testConfigurationService.js';
import { ILifecycleMainService, IWindowCloseHandler, ShutdownEvent, ShutdownReason } from '../../../lifecycle/electron-main/lifecycleMainService.js';
import { NullLogService } from '../../../log/common/log.js';
import { FocusMode } from '../../../native/common/native.js';
import { ICodeWindow } from '../../../window/electron-main/window.js';
import { CloseToTrayMainService, ITrayHost, ITrayHostFactory, ITrayMenuItem } from '../../electron-main/closeToTrayMainService.js';
import { IWindowsMainService } from '../../electron-main/windows.js';

const closeToTraySetting = 'window.closeToTray';

class FakeTrayHost extends Disposable implements ITrayHost {

	toolTip: string | undefined;
	menuItems: readonly ITrayMenuItem[] = [];
	disposeCalls = 0;

	constructor(readonly onDidClick: () => void) {
		super();
	}

	setToolTip(toolTip: string): void {
		this.toolTip = toolTip;
	}

	setContextMenu(items: readonly ITrayMenuItem[]): void {
		this.menuItems = items;
	}

	click(): void {
		this.onDidClick();
	}

	override dispose(): void {
		this.disposeCalls++;
		super.dispose();
	}
}

class FakeTrayHostFactory implements ITrayHostFactory {

	readonly iconPaths: string[] = [];
	readonly hosts: FakeTrayHost[] = [];

	create(iconPath: string, onDidClick: () => void): ITrayHost {
		this.iconPaths.push(iconPath);
		const host = new FakeTrayHost(onDidClick);
		this.hosts.push(host);
		return host;
	}
}

class FakeNativeWindow extends EventEmitter {

	visible = true;
	destroyed = false;

	constructor(readonly id: number, private readonly operations: string[]) {
		super();
	}

	isVisible(): boolean {
		return this.visible;
	}

	isDestroyed(): boolean {
		return this.destroyed;
	}

	hide(): void {
		this.visible = false;
		this.operations.push(`hide:${this.id}`);
	}

	show(): void {
		this.visible = true;
		this.operations.push(`show:${this.id}`);
		this.emit('show');
	}
}

class FakeCodeWindow {

	readonly nativeWindow: FakeNativeWindow;
	readonly win: BrowserWindow;
	readonly sent: { readonly channel: string; readonly args: readonly unknown[] }[] = [];

	constructor(readonly id: number, private readonly operations: string[]) {
		this.nativeWindow = new FakeNativeWindow(id, operations);
		this.win = this.nativeWindow as unknown as BrowserWindow;
	}

	focus(options?: { mode: FocusMode }): void {
		this.operations.push(`focus:${this.id}:${options?.mode}`);
	}

	sendWhenReady(channel: string, _token: unknown, ...args: unknown[]): void {
		this.sent.push({ channel, args });
	}
}

class FakeWindowsMainService {

	private readonly _onDidOpenWindow: Emitter<ICodeWindow>;
	readonly onDidOpenWindow;

	private readonly _onDidDestroyWindow: Emitter<ICodeWindow>;
	readonly onDidDestroyWindow;

	readonly windows: FakeCodeWindow[] = [];
	openEmptyWindowCalls = 0;

	constructor(store: DisposableStore, private readonly operations: string[]) {
		this._onDidOpenWindow = store.add(new Emitter<ICodeWindow>());
		this.onDidOpenWindow = this._onDidOpenWindow.event;
		this._onDidDestroyWindow = store.add(new Emitter<ICodeWindow>());
		this.onDidDestroyWindow = this._onDidDestroyWindow.event;
	}

	addWindow(id: number): FakeCodeWindow {
		const window = new FakeCodeWindow(id, this.operations);
		this.windows.push(window);
		this._onDidOpenWindow.fire(window as unknown as ICodeWindow);
		return window;
	}

	destroyWindow(window: FakeCodeWindow): void {
		const index = this.windows.indexOf(window);
		if (index >= 0) {
			this.windows.splice(index, 1);
		}
		window.nativeWindow.destroyed = true;
		this._onDidDestroyWindow.fire(window as unknown as ICodeWindow);
	}

	getWindows(): ICodeWindow[] {
		return this.windows as unknown as ICodeWindow[];
	}

	getWindowById(windowId: number): ICodeWindow | undefined {
		return this.windows.find(window => window.id === windowId) as unknown as ICodeWindow | undefined;
	}

	getLastActiveWindow(): ICodeWindow | undefined {
		return this.windows.at(-1) as unknown as ICodeWindow | undefined;
	}

	async openEmptyWindow(): Promise<ICodeWindow[]> {
		this.openEmptyWindowCalls++;
		return [];
	}
}

class FakeLifecycleMainService {

	private readonly _onBeforeShutdown: Emitter<void>;
	readonly onBeforeShutdown;

	private readonly _onWillShutdown: Emitter<ShutdownEvent>;
	readonly onWillShutdown;

	windowCloseHandler: IWindowCloseHandler | undefined;
	quitCalls = 0;

	constructor(store: DisposableStore, private readonly operations: string[]) {
		this._onBeforeShutdown = store.add(new Emitter<void>());
		this.onBeforeShutdown = this._onBeforeShutdown.event;
		this._onWillShutdown = store.add(new Emitter<ShutdownEvent>());
		this.onWillShutdown = this._onWillShutdown.event;
	}

	registerWindowCloseHandler(handler: IWindowCloseHandler): IDisposable {
		this.windowCloseHandler = handler;
		return toDisposable(() => {
			if (this.windowCloseHandler === handler) {
				this.windowCloseHandler = undefined;
			}
		});
	}

	requestWindowClose(window: FakeCodeWindow, pendingWindowCloseIds = new Set([window.id])): boolean {
		return this.windowCloseHandler?.handleWindowClose(window as unknown as ICodeWindow, pendingWindowCloseIds) ?? false;
	}

	async quit(): Promise<boolean> {
		this.quitCalls++;
		this.operations.push('quit');
		this._onBeforeShutdown.fire();
		return false;
	}

	willShutdown(): void {
		this._onWillShutdown.fire({ reason: ShutdownReason.QUIT, join: () => { } });
	}
}

suite('CloseToTrayMainService', () => {

	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	function createService(enabled: boolean, existingWindowCount = 0) {
		const store = disposables.add(new DisposableStore());
		const operations: string[] = [];
		const configurationService = new TestConfigurationService({ window: { closeToTray: enabled } });
		store.add(configurationService.onDidChangeConfigurationEmitter);
		const windowsMainService = new FakeWindowsMainService(store, operations);
		for (let id = 1; id <= existingWindowCount; id++) {
			windowsMainService.addWindow(id);
		}
		const lifecycleMainService = new FakeLifecycleMainService(store, operations);
		const trayHostFactory = new FakeTrayHostFactory();
		const service = store.add(new CloseToTrayMainService(
			trayHostFactory,
			'C:\\app\\resources\\win32\\code.ico',
			'Visual Studio Code',
			configurationService as IConfigurationService,
			lifecycleMainService as unknown as ILifecycleMainService,
			windowsMainService as unknown as IWindowsMainService,
			new NullLogService()
		));
		return { configurationService, lifecycleMainService, operations, service, trayHostFactory, windowsMainService };
	}

	function fireSettingChange(configurationService: TestConfigurationService, enabled: boolean): void {
		void configurationService.setUserConfiguration(closeToTraySetting, enabled);
		const event: IConfigurationChangeEvent = {
			source: ConfigurationTarget.USER,
			affectedKeys: new Set([closeToTraySetting]),
			change: { keys: [closeToTraySetting], overrides: [] },
			affectsConfiguration: key => key === closeToTraySetting
		};
		configurationService.onDidChangeConfigurationEmitter.fire(event);
	}

	test('keeps the default behavior when disabled', () => {
		const { lifecycleMainService, trayHostFactory, windowsMainService } = createService(false);
		const window = windowsMainService.addWindow(1);

		assert.deepStrictEqual({ trayCount: trayHostFactory.hosts.length, handled: lifecycleMainService.requestWindowClose(window), visible: window.nativeWindow.visible }, {
			trayCount: 0,
			handled: false,
			visible: true
		});
	});

	test('creates the tray without hiding the first window', () => {
		const { trayHostFactory, windowsMainService } = createService(true);
		const window = windowsMainService.addWindow(1);
		const host = trayHostFactory.hosts[0];

		assert.deepStrictEqual({ iconPaths: trayHostFactory.iconPaths, toolTip: host.toolTip, labels: host.menuItems.flatMap(item => item.type === 'normal' ? [item.label] : []), visible: window.nativeWindow.visible }, {
			iconPaths: ['C:\\app\\resources\\win32\\code.ico'],
			toolTip: 'Visual Studio Code',
			labels: ['Show Visual Studio Code', 'Exit'],
			visible: true
		});
	});

	test('closes non-last visible windows normally', () => {
		const { lifecycleMainService, windowsMainService } = createService(true);
		const firstWindow = windowsMainService.addWindow(1);
		windowsMainService.addWindow(2);

		assert.deepStrictEqual({ handled: lifecycleMainService.requestWindowClose(firstWindow), visible: firstWindow.nativeWindow.visible }, { handled: false, visible: true });
	});

	test('hides the last visible window', () => {
		const { lifecycleMainService, operations, windowsMainService } = createService(true);
		const window = windowsMainService.addWindow(1);

		assert.deepStrictEqual({ handled: lifecycleMainService.requestWindowClose(window), visible: window.nativeWindow.visible, operations }, {
			handled: true,
			visible: false,
			operations: ['hide:1']
		});
	});

	test('does not intercept a close request for an already hidden window', () => {
		const { lifecycleMainService, windowsMainService } = createService(true);
		const window = windowsMainService.addWindow(1);
		window.nativeWindow.visible = false;

		assert.strictEqual(lifecycleMainService.requestWindowClose(window), false);
	});

	test('keeps one window when visible windows close concurrently', () => {
		const { lifecycleMainService, windowsMainService } = createService(true);
		const firstWindow = windowsMainService.addWindow(1);
		const secondWindow = windowsMainService.addWindow(2);

		const firstHandled = lifecycleMainService.requestWindowClose(firstWindow, new Set([1]));
		const secondHandled = lifecycleMainService.requestWindowClose(secondWindow, new Set([1, 2]));

		assert.deepStrictEqual({ firstHandled, secondHandled, firstVisible: firstWindow.nativeWindow.visible, secondVisible: secondWindow.nativeWindow.visible }, {
			firstHandled: false,
			secondHandled: true,
			firstVisible: true,
			secondVisible: false
		});
	});

	test('tray click shows and focuses the hidden window', () => {
		const { lifecycleMainService, operations, trayHostFactory, windowsMainService } = createService(true);
		const window = windowsMainService.addWindow(1);
		lifecycleMainService.requestWindowClose(window);

		trayHostFactory.hosts[0].click();

		assert.deepStrictEqual(operations, ['hide:1', 'show:1', `focus:1:${FocusMode.Force}`]);
	});

	test('tray exit reveals the hidden window and runs the existing quit action', () => {
		const { lifecycleMainService, operations, trayHostFactory, windowsMainService } = createService(true);
		const window = windowsMainService.addWindow(1);
		lifecycleMainService.requestWindowClose(window);
		const exitItem = trayHostFactory.hosts[0].menuItems.find(item => item.type === 'normal' && item.label === 'Exit');

		if (!exitItem || exitItem.type !== 'normal') {
			throw new Error('Exit tray item was not registered');
		}
		exitItem.click();

		assert.deepStrictEqual({ quitCalls: lifecycleMainService.quitCalls, operations, sent: window.sent }, {
			quitCalls: 0,
			operations: ['hide:1', 'show:1', `focus:1:${FocusMode.Force}`],
			sent: [{ channel: 'vscode:runAction', args: [{ id: 'workbench.action.quit', from: 'menu' }] }]
		});
	});

	test('live disable shows hidden windows and disposes the tray', () => {
		const { configurationService, lifecycleMainService, trayHostFactory, windowsMainService } = createService(true);
		const window = windowsMainService.addWindow(1);
		lifecycleMainService.requestWindowClose(window);
		const host = trayHostFactory.hosts[0];

		fireSettingChange(configurationService, false);

		assert.deepStrictEqual({ visible: window.nativeWindow.visible, disposeCalls: host.disposeCalls, handled: lifecycleMainService.requestWindowClose(window) }, {
			visible: true,
			disposeCalls: 1,
			handled: false
		});
	});

	test('live enable creates the tray', () => {
		const { configurationService, trayHostFactory } = createService(false);

		fireSettingChange(configurationService, true);

		assert.strictEqual(trayHostFactory.hosts.length, 1);
	});

	test('Windows session end bypasses hiding', () => {
		const { lifecycleMainService, windowsMainService } = createService(true);
		const window = windowsMainService.addWindow(1);
		window.nativeWindow.emit('query-session-end');

		assert.deepStrictEqual({ handled: lifecycleMainService.requestWindowClose(window), visible: window.nativeWindow.visible }, { handled: false, visible: true });
	});

	test('Windows confirmed session end keeps bypassing hiding', () => {
		const { lifecycleMainService, windowsMainService } = createService(true);
		const window = windowsMainService.addWindow(1);
		window.nativeWindow.emit('session-end');

		assert.deepStrictEqual({ handled: lifecycleMainService.requestWindowClose(window), visible: window.nativeWindow.visible }, { handled: false, visible: true });
	});

	test('tray click opens a window when none remains', () => {
		const { trayHostFactory, windowsMainService } = createService(true);

		trayHostFactory.hosts[0].click();

		assert.strictEqual(windowsMainService.openEmptyWindowCalls, 1);
	});

	test('tray exit falls back to lifecycle quit when no window remains', () => {
		const { lifecycleMainService, trayHostFactory } = createService(true);
		const exitItem = trayHostFactory.hosts[0].menuItems.find(item => item.type === 'normal' && item.label === 'Exit');

		if (!exitItem || exitItem.type !== 'normal') {
			throw new Error('Exit tray item was not registered');
		}
		exitItem.click();

		assert.strictEqual(lifecycleMainService.quitCalls, 1);
	});

	test('shutdown disposes the tray', () => {
		const { lifecycleMainService, trayHostFactory } = createService(true);
		const host = trayHostFactory.hosts[0];

		lifecycleMainService.willShutdown();

		assert.strictEqual(host.disposeCalls, 1);
	});
});
