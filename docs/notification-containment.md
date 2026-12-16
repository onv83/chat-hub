# Guest notification containment

## Current state

The main process installs request and check handlers on the configured ChatHub service sessions before creating the first window. Saving a changed service list installs the same policy before proxy setup. Both handlers deny every guest browser permission, including calls with null webContents from worker paths. The policy stays attached to the session when guest views are reloaded or recreated.

This blocks **all guest system notifications, including favorites**, and also camera, microphone, display capture, geolocation and clipboard permissions inside the embedded messenger pages. It does not modify messenger account preferences, other browsers/native clients, unread state, or Windows notification history. Changes to main.js take effect on the next application launch. There is no new toggle that would imply favorites delivery or browser-device access is available.

Unlike the original proposed patch, this integration does not apply an allow-all handler to the default session or every `session-created` event. Only sessions named by configured services are touched. There is currently no scoped consent path for any guest permission.

Recheck this policy whenever Electron or the supported messenger functions change. Add a scoped, explicit consent flow before enabling any feature that needs a browser or device permission.

## Delivery status: not connected

The favorites notification delivery feature is **not connected**. There is no trusted message-event source, no per-service adapter, no production stream, timer or IPC entry point, and `notification-broker.js` / `notification-ledger.js` are not included in the portable package (`scripts/package-portable.mjs`, `appFiles`). `notification-broker.js` exports `DELIVERY_STATUS = { connected: false, state: 'not-connected', reason: 'no-trusted-event-source', ... }`; the renderer shows the same status in Settings → unread indicators and in the diagnostics report field `notificationDelivery`. The event-fastpath counter is named `unreadTransitions`: it counts unread 0→N transitions, not confirmed Windows notification shows. The separate messenger-session warnings (MAX/Telegram logout) are their own mechanism, not message delivery.

## Inert broker foundation

`notification-broker.js` and `notification-ledger.js` are not imported by main, preload, or renderer. No production stream, timer, IPC entrypoint, ledger file, or synthetic message is created. Unit tests inject fake notifications and synthetic events; they do not show OS toasts.

The broker accepts explicit incoming live message events only, with exact service/account/chat favorite bindings. It rejects self, replay, bootstrap and unread-delta observations. Stream retirement and favorite removal/rebinding revoke pending click routes. Its single-writer ledger is an append-only journal: each claim appends exactly one 64-hex SHA-256 line plus a newline and fsyncs, so write cost does not grow with history. The unique key is the composite `[serviceId, accountId, chatId, eventId]` string; a repeated key returns a duplicate and is not shown. A torn last line is discarded on open; complete records are kept. It claims before display, which means at-most-once **attempt**, not guaranteed delivery: a crash between claim and show loses the notification. The return value `shown` means show() returned, not that Windows confirmed delivery.

## Remaining work before favorites delivery

1. Supply and validate real message-event adapters for each service. MM/TG/MAX/Telemost are all blocked pending verified feeds, stable event IDs, current account/self identity, a post-bootstrap watermark and canonical favorite bindings. Do not infer messages from unread deltas or match chats by title. Do not invent a MAX/Telemost user API.
2. Keep openStream/setFavorites in trusted main-process code. Do not expose them directly to guests. Retire streams on logout/reconnect and revalidate current favorites/account at delivery and click.
3. Before enabling, re-run the package-inclusion check: every module required by main must be listed in `appFiles`, and the broker/ledger module pair must be added deliberately. Do not ship them while `DELIVERY_STATUS.connected` is false.
4. Connect the exact trusted pinId/serviceId/accountId/chatId/url click route to shell selection. Review pending-toast lifetime, Action Center behavior, disposal and ledger growth before enabling production.
5. Verify Windows attribution separately from content branding. The broker requests title `Chat Hub` and an injected local icon; it is not proof of the Windows sender name/logo. Existing sources use productName `ChatHub`, `BrowserWindow.icon` = `build/icon.ico`, and a dev-only AppUserModelID `ChatHub.Dev`. Existing Windows-branding instructions concern executable/window/taskbar resources. The stable app's shortcut/package identity and AppUserModelID still need an agreed, tested notification branding plan. Reuse `build/icon_256.png` or `build/icon.ico`; no rcedit, executable changes, shortcut changes or real OS toasts were performed here.
6. With authorization, launch the changed app and verify containment with a controlled real-message test. Favorites delivery and Windows click/branding acceptance remain open until their separate end-to-end test passes.

The existing Telemost popup/navigation guard is unchanged. Its subframe/OAuth behavior is a separate known follow-up, not fixed by notification containment.

## Offline verification

`npm test` includes the session-policy integration harness, broker and ledger suites, the P3-03 status/metric/package suite, alongside existing config/startup/navigation/renderer regressions. The harness executes the real main.js with fake Electron sessions and temporary filesystem fixtures. It checks all four partitions, null/undefined contents, non-notification semantics, untouched unrelated/default sessions, startup order and service additions.

The P3-03 suite checks that the Settings status is visibly `not-connected`, that the diagnostics counter is `unreadTransitions` rather than a delivery count, that dedup is keyed by the composite unique key and survives reopen, that one claim appends one fixed-size record regardless of history, that a failed append is not acknowledged, and that the portable `appFiles` list does not include the inert broker/ledger while containing every local module required by main.

No account settings, personal messages or real OS notification APIs are accessed by these tests.
