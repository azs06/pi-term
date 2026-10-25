/*
 * What the pages region starts with the page (main.tsx calls these once, after the first route): Web Push (app.js
 * setupPush: register /sw.js, re-announce the subscription, show Settings → Notifications) and a tapped notification
 * switching chats in place (the service worker's `open` message, answered so it doesn't navigate). Stubs until ported.
 */
export function setupPush(): void {}

export function installNotificationTaps(): void {}
