/**
 * background.js
 * -----------------------------------------------------------------------
 * Minimal service worker. Currently just here as a placeholder/extension
 * point — e.g. if you later want to:
 *   - Periodically re-sync the index in the background (chrome.alarms)
 *   - Show a badge count of new messages
 *   - Handle messages from content.js if you split logic across contexts
 * -----------------------------------------------------------------------
 */

chrome.runtime.onInstalled.addListener(() => {
  console.log("[nebulaONE Full-Text Search] Extension installed.");
});

// Example: periodic background re-index every 15 minutes (optional).
// Uncomment if you want auto-refresh without the user clicking the button.
//
// chrome.alarms.create("nebula-resync", { periodInMinutes: 15 });
// chrome.alarms.onAlarm.addListener((alarm) => {
//   if (alarm.name === "nebula-resync") {
//     chrome.tabs.query({ url: "https://cf.nebulaone.ai/*" }, (tabs) => {
//       tabs.forEach((tab) => {
//         chrome.tabs.sendMessage(tab.id, { type: "RESYNC_INDEX" });
//       });
//     });
//   }
// });
