const NOTION_URL_RE = /^https?:\/\/([^/]+\.)?notion\.(so|site)\//i;

const DEFAULT_ICON = {
  16: "icons/icon-16.png",
  32: "icons/icon-32.png",
  48: "icons/icon-48.png",
  128: "icons/icon-128.png"
};

const SUCCESS_ICON = {
  16: "icons/icon-16-success.png",
  32: "icons/icon-32-success.png",
  48: "icons/icon-48-success.png",
  128: "icons/icon-128-success.png"
};

const ERROR_BADGE = { text: "!", color: "#dc2626" };

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab?.id) {
    return;
  }

  if (!tab.url || !NOTION_URL_RE.test(tab.url)) {
    await flashBadge(tab.id, ERROR_BADGE);
    return;
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ["inject.js"]
    });
  } catch (error) {
    console.error("Notion Markdown injection failed:", error);
    await flashBadge(tab.id, ERROR_BADGE);
  }
});

chrome.runtime.onMessage.addListener((message, sender) => {
  if (!message || message.type !== "NOTION_MD_COPY_RESULT") {
    return;
  }

  const tabId = sender?.tab?.id;
  if (!tabId) {
    return;
  }

  if (message.ok) {
    flashSuccessIcon(tabId);
  } else {
    console.warn("Notion Markdown copy failed:", message.error);
    flashBadge(tabId, ERROR_BADGE);
  }
});

async function flashSuccessIcon(tabId, duration = 3000) {
  try {
    await chrome.action.setIcon({ tabId, path: SUCCESS_ICON });
  } catch (error) {
    console.warn("Unable to set success icon:", error);
  }

  setTimeout(() => {
    chrome.action.setIcon({ tabId, path: DEFAULT_ICON });
  }, duration);
}

async function flashBadge(tabId, badge, duration = 3000) {
  try {
    await chrome.action.setBadgeBackgroundColor({ tabId, color: badge.color });
    if (chrome.action.setBadgeTextColor) {
      await chrome.action.setBadgeTextColor({ tabId, color: "#ffffff" });
    }
    await chrome.action.setBadgeText({ tabId, text: badge.text });
  } catch (error) {
    console.warn("Unable to set badge:", error);
  }

  setTimeout(() => {
    chrome.action.setBadgeText({ tabId, text: "" });
  }, duration);
}
