/**
 * The core daemon's clients (#131): the browsers.
 *
 * - A `ClientRegistry` (#126) becomes the host's broker for dialogs
 *   (`host.useBroker`) and the app's surface (`app.attachSurface`), so a
 *   prompt or a navigation goes to the client whose request caused it, and
 *   one with no originating client is told to everyone and taken as
 *   cancelled. There is no fallback client: the daemon has no window of its
 *   own.
 * - Opening things, the clipboard and notifications stay with the default
 *   broker: they act on this Mac, which is where a loopback client is.
 * - The web workbench (`src/app/webWorkbench.ts`): loopback, LAN, settings
 *   sync. `loginLink` is what `web.link` (`aw web open`, the app's launcher)
 *   returns.
 */
import type { AgentWranglerApp } from '../app/createApp';
import { startWebWorkbench, type WebWorkbench } from '../app/webWorkbench';
import { workbenchUi } from '../app/workbenchHosts';
import { ClientRegistry } from '../core/clients';
import type { HostNotice } from '../host/hostServices';
import type { ControlWebLinkResult } from '../core/control/protocol';
import type { Disposable } from '../core/events';
import { createDefaultClientBroker } from '../node/clientBroker';
import { createMacShell } from '../node/macShell';
import type { WebDeviceStore } from '../core/web/devices';
import type { NodeHost } from '../node/nodeHost';

export interface DaemonClientsOptions {
  app: AgentWranglerApp;
  host: NodeHost;
  log: (message: string) => void;
  /** `dist/webview`, readable by plain Node. Absent: no web workbench (tests of the core alone). */
  webviewDir?: string;
  /** The process's device store, shared with `aw web devices` on the control socket (#137). */
  devices?: WebDeviceStore;
}

export interface DaemonClients extends Disposable {
  readonly registry: ClientRegistry;
  readonly web: WebWorkbench | undefined;
  loginLink(): ControlWebLinkResult | undefined;
  /** `aw web pair`: an offer, or undefined while LAN access is not listening. */
  pairingOffer(): ReturnType<WebWorkbench['pairingOffer']>;
  /** After a wake: the LAN addresses may have changed. */
  refresh(): void;
}

export function startDaemonClients(opts: DaemonClientsOptions): DaemonClients {
  const { app, host, log } = opts;
  const registry = new ClientRegistry({ log });
  const local = createDefaultClientBroker({ log });
  // Dialogs and the shell go to the client that asked (#126, #140). The Mac's
  // own shell is only for a loopback browser's "Open on this Mac".
  const macShell = createMacShell(log);
  // Notices (#141, #211): the app's notification policy (`app.notices`) picks one channel per
  // event. The channels are here: browser tabs, and paired remote devices by Web Push (#177).
  // The host has no native banner (#161): osascript's is Script Editor's.
  const native = local.notify;
  const channels = app.notices.attachChannels({
    tab: {
      available: () => registry.notifiable(),
      // A browser needs a tag to collapse repeats on; each tab hides its copy while it is looked at.
      send: (n) =>
        n.tag !== undefined &&
        registry.notify({ title: n.title, body: n.body, tag: n.tag, ...(n.sessionKey !== undefined ? { sessionKey: n.sessionKey } : {}) }) > 0,
    },
    push: {
      available: () => web?.canRelayPush() === true,
      send: (n) => n.tag !== undefined && web?.relayPush(n) === true,
    },
    ...(native ? { mac: { available: () => true, send: (n: HostNotice) => (native(n), true) } } : {}),
  });
  host.useBroker({
    ...local,
    dialogs: registry.dialogs,
    shell: registry.shell,
    // The app's own notices (missions, jobs, proposals): through the same policy.
    notify: (notice) => app.notices.other(notice),
  });
  app.attachSurface(registry.surface);
  // Assigned once; the push channel above reads it only when a notice arrives, after this.
  const web: WebWorkbench | undefined = opts.webviewDir
    ? startWebWorkbench({
        app,
        host,
        ui: workbenchUi(host, log),
        clients: registry,
        log,
        hostShell: macShell,
        devices: opts.devices,
        webviewDir: opts.webviewDir,
      })
    : undefined;
  if (!web) log('web: no workbench assets given; the browser workbench is off');
  return {
    registry,
    web,
    loginLink: () => web?.loginLink(),
    pairingOffer: () => web?.pairingOffer(),
    refresh: () => web?.refresh(),
    dispose: () => {
      web?.dispose();
      channels.dispose();
      host.useBroker(undefined);
    },
  };
}
