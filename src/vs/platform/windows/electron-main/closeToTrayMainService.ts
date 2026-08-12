/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import electron, { MenuItemConstructorOptions } from 'electron';
import { RunOnceScheduler } from '../../../base/common/async.js';
import { CancellationToken } from '../../../base/common/cancellation.js';
import { Event } from '../../../base/common/event.js';
import { Disposable, DisposableMap, DisposableStore, IDisposable, MutableDisposable } from '../../../base/common/lifecycle.js';
import { localize } from '../../../nls.js';
import { IConfigurationService } from '../../configuration/common/configuration.js';
import { ILifecycleMainService, IWindowCloseHandler } from '../../lifecycle/electron-main/lifecycleMainService.js';
import { ILogService } from '../../log/common/log.js';
import { FocusMode } from '../../native/common/native.js';
import { INativeRunActionInWindowRequest } from '../../window/common/window.js';
import { ICodeWindow } from '../../window/electron-main/window.js';
import { IWindowsMainService, OpenContext } from './windows.js';

const CLOSE_TO_TRAY_SETTING = 'window.closeToTray';
const SESSION_END_RESET_DELAY = 30_000;

export type ITrayMenuItem = { readonly type: 'normal'; readonly label: string; readonly click: () => void } | { readonly type: 'separator' };

export interface ITrayHost extends IDisposable {
	setToolTip(toolTip: string): void;
	setContextMenu(items: readonly ITrayMenuItem[]): void;
}

export interface ITrayHostFactory {
	create(iconPath: string, onDidClick: () => void): ITrayHost;
}

class ElectronTrayHost implements ITrayHost {

	private readonly tray: electron.Tray;

	constructor(iconPath: string, private readonly onDidClick: () => void) {
		this.tray = new electron.Tray(iconPath);
		this.tray.on('click', this.onDidClick);
	}

	setToolTip(toolTip: string): void {
		this.tray.setToolTip(toolTip);
	}

	setContextMenu(items: readonly ITrayMenuItem[]): void {
		const template: MenuItemConstructorOptions[] = items.map(item => item.type === 'separator' ? { type: item.type } : { label: item.label, click: item.click });
		this.tray.setContextMenu(electron.Menu.buildFromTemplate(template));
	}

	dispose(): void {
		this.tray.removeListener('click', this.onDidClick);
		this.tray.destroy();
	}
}

export const electronTrayHostFactory: ITrayHostFactory = {
	create: (iconPath, onDidClick) => new ElectronTrayHost(iconPath, onDidClick)
};

export class CloseToTrayMainService extends Disposable implements IWindowCloseHandler {

	private readonly trayHost = this._register(new MutableDisposable<ITrayHost>());
	private readonly windowListeners = this._register(new DisposableMap<number>());
	private readonly hiddenWindowIds = new Set<number>();
	private readonly sessionEndReset = this._register(new RunOnceScheduler(() => this.sessionEnding = false, SESSION_END_RESET_DELAY));
	private sessionEnding = false;

	constructor(
		private readonly trayHostFactory: ITrayHostFactory,
		private readonly trayIconPath: string,
		private readonly productName: string,
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@ILifecycleMainService private readonly lifecycleMainService: ILifecycleMainService,
		@IWindowsMainService private readonly windowsMainService: IWindowsMainService,
		@ILogService private readonly logService: ILogService
	) {
		super();

		this._register(this.lifecycleMainService.registerWindowCloseHandler(this));
		this._register(this.configurationService.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration(CLOSE_TO_TRAY_SETTING)) {
				this.updateTray();
			}
		}));
		this._register(this.windowsMainService.onDidOpenWindow(window => this.registerWindow(window)));
		this._register(this.windowsMainService.onDidDestroyWindow(window => {
			this.hiddenWindowIds.delete(window.id);
			this.windowListeners.deleteAndDispose(window.id);
		}));
		this._register(this.lifecycleMainService.onBeforeShutdown(() => {
			if (this.hiddenWindowIds.size > 0) {
				this.showExistingWindow();
			}
		}));
		this._register(this.lifecycleMainService.onWillShutdown(() => this.disposeTray(false)));

		for (const window of this.windowsMainService.getWindows()) {
			this.registerWindow(window);
		}
		this.updateTray();
	}

	handleWindowClose(window: ICodeWindow, pendingWindowCloseIds: ReadonlySet<number>): boolean {
		const nativeWindow = window.win;
		if (this.sessionEnding || !this.trayHost.value || !nativeWindow || nativeWindow.isDestroyed() || !nativeWindow.isVisible()) {
			return false;
		}

		const hasOtherVisibleWindow = this.windowsMainService.getWindows().some(candidate =>
			candidate.id !== window.id && !pendingWindowCloseIds.has(candidate.id) && candidate.win?.isVisible()
		);
		if (hasOtherVisibleWindow) {
			return false;
		}

		this.hiddenWindowIds.add(window.id);
		nativeWindow.hide();
		this.logService.trace(`[CloseToTray] hid window ${window.id}`);

		return true;
	}

	private registerWindow(window: ICodeWindow): void {
		const nativeWindow = window.win;
		if (!nativeWindow) {
			return;
		}

		const listeners = new DisposableStore();
		listeners.add(Event.fromNodeEventEmitter<Electron.Event>(nativeWindow, 'query-session-end')(() => {
			this.sessionEnding = true;
			this.sessionEndReset.schedule();
		}));
		listeners.add(Event.fromNodeEventEmitter<Electron.Event>(nativeWindow, 'session-end')(() => {
			this.sessionEnding = true;
			this.sessionEndReset.cancel();
		}));
		listeners.add(Event.fromNodeEventEmitter<Electron.Event>(nativeWindow, 'show')(() => this.hiddenWindowIds.delete(window.id)));
		listeners.add(Event.fromNodeEventEmitter<Electron.Event>(nativeWindow, 'closed')(() => {
			this.hiddenWindowIds.delete(window.id);
			this.windowListeners.deleteAndDispose(window.id);
		}));
		this.windowListeners.set(window.id, listeners);
	}

	private updateTray(): void {
		const enabled = this.configurationService.getValue<boolean>(CLOSE_TO_TRAY_SETTING) === true;
		if (!enabled) {
			this.disposeTray(true);
			return;
		}

		if (this.trayHost.value) {
			return;
		}

		let trayHost: ITrayHost | undefined;
		try {
			trayHost = this.trayHostFactory.create(this.trayIconPath, () => this.showWindow());
			trayHost.setToolTip(this.productName);
			trayHost.setContextMenu([
				{ type: 'normal', label: localize('closeToTray.show', "Show {0}", this.productName), click: () => this.showWindow() },
				{ type: 'separator' },
				{ type: 'normal', label: localize('closeToTray.exit', "Exit"), click: () => this.quit() }
			]);
			this.trayHost.value = trayHost;
			this.logService.trace('[CloseToTray] tray created');
		} catch (error) {
			trayHost?.dispose();
			this.logService.error('[CloseToTray] failed to create tray', error);
		}
	}

	private quit(): void {
		const window = this.showExistingWindow();
		if (!window) {
			void this.lifecycleMainService.quit();
			return;
		}

		const request: INativeRunActionInWindowRequest = { id: 'workbench.action.quit', from: 'menu' };
		window.sendWhenReady('vscode:runAction', CancellationToken.None, request);
	}

	private showWindow(): void {
		if (this.showExistingWindow()) {
			return;
		}

		void this.windowsMainService.openEmptyWindow({ context: OpenContext.DESKTOP }).catch(error => {
			this.logService.error('[CloseToTray] failed to open a window', error);
		});
	}

	private showExistingWindow(): ICodeWindow | undefined {
		let windowToFocus: ICodeWindow | undefined;
		for (const windowId of this.hiddenWindowIds) {
			const window = this.windowsMainService.getWindowById(windowId);
			const nativeWindow = window?.win;
			if (window && nativeWindow && !nativeWindow.isDestroyed()) {
				nativeWindow.show();
				windowToFocus = window;
			}
		}
		const showedHiddenWindow = !!windowToFocus;
		this.hiddenWindowIds.clear();

		windowToFocus ??= this.windowsMainService.getLastActiveWindow();
		const nativeWindow = windowToFocus?.win;
		if (!windowToFocus || !nativeWindow || nativeWindow.isDestroyed()) {
			return undefined;
		}

		if (!showedHiddenWindow) {
			nativeWindow.show();
		}
		windowToFocus.focus({ mode: FocusMode.Force });
		return windowToFocus;
	}

	private disposeTray(showWindow: boolean): void {
		if (showWindow && this.hiddenWindowIds.size > 0) {
			this.showExistingWindow();
		} else {
			this.hiddenWindowIds.clear();
		}

		this.trayHost.clear();
	}
}
