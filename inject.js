(() => {
  const resultMessage = {
    type: "NOTION_MD_COPY_RESULT",
    ok: false,
    error: null,
    length: 0
  };

  const sendResult = () => {
    try {
      chrome.runtime.sendMessage(resultMessage);
    } catch (error) {
      // If messaging fails, there is nothing else to do.
    }
  };

  const run = async () => {
    const markdown = extractMarkdown();
    if (!markdown || !markdown.trim()) {
      resultMessage.error = "No Notion content found.";
      sendResult();
      return;
    }

    const ok = await copyToClipboard(markdown);
    resultMessage.ok = ok;
    resultMessage.length = markdown.length;
    if (!ok) {
      resultMessage.error = "Clipboard write failed.";
    }

    sendResult();
  };

  run().catch((error) => {
    resultMessage.error = error?.message || String(error);
    sendResult();
  });

  function extractMarkdown() {
    const root = selectContentRoot();
    if (!root) {
      return "";
    }

    const blocks = getBlocksInOrder(root);
    let markdown = "";

    if (blocks.length) {
      markdown = blocksToMarkdown(blocks, root);
    } else {
      markdown = blockToMarkdownNonList(root, root);
    }

    return normalizeMarkdown(markdown);
  }

  function selectContentRoot() {
    const selectors = [
      ".notion-page-content",
      "main .notion-page-content",
      "[role='main'] .notion-page-content",
      "[data-page-content='true']",
      "[role='main']",
      "main",
      "article"
    ];

    let best = null;
    let bestLength = 0;

    for (const selector of selectors) {
      const el = document.querySelector(selector);
      if (!el) {
        continue;
      }

      const length = (el.innerText || "").trim().length;
      if (length > bestLength) {
        best = el;
        bestLength = length;
      }
    }

    return best || document.body;
  }

  function getBlocksInOrder(root) {
    const allBlocks = Array.from(root.querySelectorAll("[data-block-id]"));
    if (allBlocks.length) {
      return allBlocks;
    }
    return [];
  }

  function blocksToMarkdown(blocks, root) {
    const listInfoMap = buildListInfo(blocks, root);
    const chunks = [];
    let currentList = null;
    const listState = { counters: [] };

    for (const block of blocks) {
      const listInfo = listInfoMap.get(block);
      if (listInfo) {
        const line = renderListItem(block, listInfo, listState);
        if (line) {
          if (!currentList) {
            currentList = [];
          }
          currentList.push(line);
        }
        continue;
      }

      if (currentList) {
        chunks.push(currentList.join("\n"));
        currentList = null;
        listState.counters = [];
      }

      const md = blockToMarkdownNonList(block, block);
      if (md) {
        chunks.push(md);
      }
    }

    if (currentList) {
      chunks.push(currentList.join("\n"));
    }

    return chunks.join("\n\n");
  }

  function buildListInfo(blocks, root) {
    const listCandidates = [];
    for (const block of blocks) {
      if (!isVisible(block)) {
        continue;
      }
      const listType = detectListType(block);
      if (!listType) {
        continue;
      }
      const checkbox = listType === "todo" ? block.querySelector("input[type='checkbox']") : null;
      listCandidates.push({
        block,
        listType,
        checked: checkbox ? checkbox.checked : false
      });
    }

    if (!listCandidates.length) {
      return new Map();
    }

    const leftValues = [];
    const leftMap = new Map();
    for (const item of listCandidates) {
      const left = getListTextLeft(item.block, root);
      leftMap.set(item.block, left);
      if (Number.isFinite(left)) {
        leftValues.push(left);
      }
    }

    const indentLevels = buildIndentLevels(leftValues);
    const infoMap = new Map();
    for (const item of listCandidates) {
      let depth = getIndentFromAttributes(item.block);
      if (depth == null) {
        const left = leftMap.get(item.block);
        if (Number.isFinite(left) && indentLevels.length) {
          depth = nearestLevelIndex(indentLevels, left);
        } else {
          depth = 0;
        }
      }
      infoMap.set(item.block, {
        listType: item.listType,
        depth,
        checked: item.checked
      });
    }

    return infoMap;
  }

  function renderListItem(block, listInfo, listState) {
    const depth = Math.max(0, listInfo.depth || 0);
    const indent = "    ".repeat(depth);
    const text = getListItemText(block, listInfo);

    if (!text) {
      return "";
    }

    if (listInfo.listType === "numbered") {
      const index = nextOrderedNumber(depth, listState);
      const line = `${indent}${index}. ${text}`.trimEnd();
      return line.trim() ? line : "";
    }

    registerListType(depth, listInfo.listType, listState);
    const prefix =
      listInfo.listType === "todo" ? `- [${listInfo.checked ? "x" : " "}] ` : "- ";
    const line = `${indent}${prefix}${text}`.trimEnd();
    return line.trim() ? line : "";
  }

  function nextOrderedNumber(depth, listState) {
    listState.counters = listState.counters.slice(0, depth + 1);
    const entry = listState.counters[depth] || { type: null, counter: 0 };
    if (entry.type !== "numbered") {
      entry.counter = 0;
    }
    entry.counter += 1;
    entry.type = "numbered";
    listState.counters[depth] = entry;
    return entry.counter;
  }

  function registerListType(depth, type, listState) {
    listState.counters = listState.counters.slice(0, depth + 1);
    const entry = listState.counters[depth] || { type: null, counter: 0 };
    entry.type = type;
    listState.counters[depth] = entry;
  }

  function blockToMarkdownNonList(block, rootBlock) {
    if (!block || !isVisible(block)) {
      return "";
    }

    if (isPropertyBlock(block)) {
      const propertyMarkdown = propertyBlockToMarkdown(block);
      if (propertyMarkdown !== null) {
        return propertyMarkdown;
      }
    }

    const codeMarkdown = findCodeBlock(block);
    if (codeMarkdown) {
      return codeMarkdown;
    }

    const table = block.querySelector("table");
    if (table) {
      const tableMarkdown = tableToMarkdown(table, rootBlock);
      if (tableMarkdown) {
        return tableMarkdown;
      }
    }

    const heading = findHeading(block);
    if (heading) {
      const text = inlineMarkdown(heading.element, rootBlock).trim();
      if (!text) {
        return "";
      }
      const isPageTitle =
        heading.isPageTitle || isDocumentTitleMatch(text);
      const level = isPageTitle ? 1 : Math.max(2, heading.level - 1);
      return `${"#".repeat(level)} ${text}`.trim();
    }

    if (isDividerBlock(block)) {
      return "---";
    }

    const quote = block.querySelector("blockquote");
    if (quote) {
      return blockquoteToMarkdown(quote, rootBlock);
    }

    const list = block.querySelector("ul, ol");
    if (list) {
      return listToMarkdown(list, 0, rootBlock);
    }

    const image = block.querySelector("img");
    const textContent = normalizeInlineWhitespace(inlineMarkdown(block, rootBlock)).trim();
    if (image && !textContent) {
      const imageMarkdown = imageToMarkdown(image);
      if (imageMarkdown) {
        return imageMarkdown;
      }
    }

    return textContent;
  }

  function detectListType(block) {
    if (!block) {
      return null;
    }

    if (block.querySelector("input[type='checkbox']")) {
      return "todo";
    }

    const classText = String(block.className || "").toLowerCase();
    if (classText.includes("to_do") || classText.includes("todo")) {
      return "todo";
    }
    if (classText.includes("bulleted") || classText.includes("bullet")) {
      return "bulleted";
    }
    if (classText.includes("numbered") || classText.includes("ordered")) {
      return "numbered";
    }

    const datasetText = collectDatasetText(block);
    if (datasetText.includes("to_do") || datasetText.includes("todo")) {
      return "todo";
    }
    if (datasetText.includes("bulleted") || datasetText.includes("bullet")) {
      return "bulleted";
    }
    if (datasetText.includes("numbered") || datasetText.includes("ordered")) {
      return "numbered";
    }

    if (block.tagName === "LI") {
      const marker = findListMarkerText(block);
      if (marker && /\d/.test(marker)) {
        return "numbered";
      }
      return "bulleted";
    }

    const role = (block.getAttribute("role") || "").toLowerCase();
    if (role === "listitem") {
      const marker = findListMarkerText(block);
      if (marker && /\d/.test(marker)) {
        return "numbered";
      }
      return "bulleted";
    }

    const marker = findListMarkerText(block);
    if (marker) {
      if (/^\d+/.test(marker)) {
        return "numbered";
      }
      if (/[•◦·–-]/.test(marker)) {
        return "bulleted";
      }
    }

    return null;
  }

  function collectDatasetText(block) {
    if (!block?.dataset) {
      return "";
    }
    return Object.values(block.dataset).join(" ").toLowerCase();
  }

  function findListMarkerText(block) {
    const markerSelectors = [
      "[data-notion-list-marker]",
      "[data-list-marker]",
      "[data-marker]",
      "[aria-hidden='true']"
    ];
    const elements = Array.from(block.querySelectorAll(markerSelectors.join(",")));
    for (const element of elements) {
      const text = (element.textContent || "").trim();
      if (!text) {
        continue;
      }
      if (text.length > 6) {
        continue;
      }
      if (/^\d+[.)]?$/.test(text)) {
        return text;
      }
      if (/^[•◦·–-]$/.test(text)) {
        return text;
      }
    }
    return "";
  }

  function getListItemText(block, listInfo) {
    const raw = collectInlineChildrenExceptLists(block, block).replace(/\s+/g, " ").trim();
    if (!raw) {
      return "";
    }
    return stripListMarker(raw, listInfo?.listType);
  }

  function stripListMarker(text, listType) {
    if (!text) {
      return "";
    }
    let cleaned = text;
    if (listType === "numbered") {
      cleaned = cleaned.replace(/^\s*\d+[.)]?\s+/, "");
    } else if (listType === "bulleted") {
      cleaned = cleaned.replace(/^\s*[•◦·–-]\s+/, "");
    } else if (listType === "todo") {
      cleaned = cleaned.replace(/^\s*\[(x| )\]\s+/i, "");
    }
    return cleaned.trim();
  }

  function getIndentFromAttributes(block) {
    const ariaLevel = block.getAttribute("aria-level");
    if (ariaLevel) {
      const value = Number.parseInt(ariaLevel, 10);
      if (Number.isFinite(value)) {
        return Math.max(0, value - 1);
      }
    }

    const attrNames = ["data-level", "data-indent", "data-list-indent"];
    for (const name of attrNames) {
      const raw = block.getAttribute(name);
      if (!raw) {
        continue;
      }
      const value = Number.parseInt(raw, 10);
      if (Number.isFinite(value)) {
        return Math.max(0, value);
      }
    }

    return null;
  }

  function getListTextLeft(block, root) {
    const rootRect = root?.getBoundingClientRect ? root.getBoundingClientRect() : { left: 0 };
    const textLeft = findFirstTextLeft(block);
    if (Number.isFinite(textLeft)) {
      return textLeft - rootRect.left;
    }

    const blockRect = block.getBoundingClientRect?.();
    if (blockRect) {
      return blockRect.left - rootRect.left;
    }

    return null;
  }

  function findFirstTextLeft(element) {
    const walker = document.createTreeWalker(
      element,
      NodeFilter.SHOW_TEXT,
      {
        acceptNode: (node) => {
          if (!node.nodeValue || !node.nodeValue.trim()) {
            return NodeFilter.FILTER_REJECT;
          }
          const parent = node.parentElement;
          if (!parent) {
            return NodeFilter.FILTER_REJECT;
          }
          if (parent.closest("[aria-hidden='true']")) {
            return NodeFilter.FILTER_REJECT;
          }
          const parentBlock = parent.closest("[data-block-id]");
          if (parentBlock && parentBlock !== element) {
            return NodeFilter.FILTER_REJECT;
          }
          return NodeFilter.FILTER_ACCEPT;
        }
      }
    );

    let node = walker.nextNode();
    while (node) {
      try {
        const range = document.createRange();
        range.selectNodeContents(node);
        const rects = range.getClientRects();
        if (rects.length) {
          return rects[0].left;
        }
      } catch (error) {
        // Ignore DOM exceptions for detached nodes.
      }
      node = walker.nextNode();
    }

    return null;
  }

  function buildIndentLevels(values) {
    if (!values.length) {
      return [];
    }
    const sorted = values.slice().sort((a, b) => a - b);
    const levels = [];
    const tolerance = 12;
    for (const value of sorted) {
      if (!levels.some((level) => Math.abs(level - value) <= tolerance)) {
        levels.push(value);
      }
    }
    return levels;
  }

  function nearestLevelIndex(levels, value) {
    let bestIndex = 0;
    let bestDistance = Infinity;
    levels.forEach((level, index) => {
      const distance = Math.abs(level - value);
      if (distance < bestDistance) {
        bestDistance = distance;
        bestIndex = index;
      }
    });
    return bestIndex;
  }

  function isVisible(element) {
    if (!(element instanceof Element)) {
      return false;
    }
    if (element.getClientRects().length === 0) {
      return false;
    }
    const style = window.getComputedStyle(element);
    if (!style) {
      return true;
    }
    return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
  }

  function findHeading(block) {
    const headingElement = block.querySelector("h1, h2, h3, h4, h5, h6");
    if (headingElement) {
      const level = Number(headingElement.tagName.slice(1)) || 1;
      return {
        element: headingElement,
        level: clampHeadingLevel(level),
        isPageTitle: isPageTitleElement(headingElement)
      };
    }

    const roleHeading = block.querySelector("[role='heading']");
    if (roleHeading) {
      const level = Number(roleHeading.getAttribute("aria-level")) || 1;
      return {
        element: roleHeading,
        level: clampHeadingLevel(level),
        isPageTitle: isPageTitleElement(roleHeading)
      };
    }

    return null;
  }

  function isDocumentTitleMatch(text) {
    const pageTitle = getPageTitleFromDocument();
    if (!pageTitle) {
      return false;
    }
    return normalizeComparableText(text) === normalizeComparableText(pageTitle);
  }

  function getPageTitleFromDocument() {
    if (getPageTitleFromDocument.cached != null) {
      return getPageTitleFromDocument.cached;
    }
    const titleEl = document.querySelector(
      ".notion-page-title, [data-page-title], [data-page-title='true']"
    );
    const fromDom = titleEl ? (titleEl.innerText || titleEl.textContent || "") : "";
    const fromTitle = document.title || "";
    const cleaned = stripZeroWidth(fromDom).trim() || cleanDocumentTitle(fromTitle);
    getPageTitleFromDocument.cached = cleaned.trim();
    return getPageTitleFromDocument.cached;
  }
  getPageTitleFromDocument.cached = null;

  function cleanDocumentTitle(title) {
    const stripped = stripZeroWidth(String(title || "")).trim();
    if (!stripped) {
      return "";
    }
    return stripped
      .replace(/\s+[—-]\s*Notion$/i, "")
      .replace(/\s+\|\s*Notion$/i, "")
      .replace(/\s+-\s*Notion$/i, "")
      .trim();
  }

  function normalizeComparableText(text) {
    return stripZeroWidth(String(text || ""))
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  }

  function clampHeadingLevel(level) {
    return Math.min(6, Math.max(1, level));
  }

  function isPageTitleElement(element) {
    if (!element) {
      return false;
    }
    const selectors = [
      ".notion-page-title",
      "[data-page-title]",
      "[data-page-title='true']"
    ];
    const selector = selectors.join(",");
    if (element.matches?.(selector) || element.closest?.(selector)) {
      return true;
    }
    const classText = String(element.className || "").toLowerCase();
    if (classText.includes("page-title")) {
      return true;
    }
    const dataText = collectDatasetText(element);
    return dataText.includes("page-title");
  }

  function isPropertyBlock(block) {
    if (!block) {
      return false;
    }
    const selectors = [
      ".notion-property",
      ".notion-property-name",
      ".notion-property-value",
      ".notion-property-row",
      ".notion-page-property",
      ".notion-page-properties",
      "[data-page-properties]",
      "[data-page-property]",
      "[data-property]",
      "[data-property-id]",
      "[data-property-name]",
      "[data-property-value]",
      "[data-property-type]",
      "[data-property-key]"
    ];
    const selector = selectors.join(",");
    if (block.matches?.(selector) || block.closest?.(selector)) {
      return true;
    }
    const classText = String(block.className || "").toLowerCase();
    if (classText.includes("property")) {
      return true;
    }
    const dataText = collectDatasetText(block);
    if (dataText.includes("property")) {
      return true;
    }
    if (block.querySelector?.("[data-property-id], [data-property-name], [data-property-value]")) {
      return true;
    }
    return Boolean(block.querySelector?.("[class*='property']"));
  }

  function propertyBlockToMarkdown(block) {
    const propertyRowSelector =
      "[data-property-id], [data-property-name], [data-property-value], [data-property-type], .notion-page-property, .notion-property";
    const rowCount = block.querySelectorAll?.(propertyRowSelector).length || 0;
    if (rowCount > 1 && !block.matches?.(propertyRowSelector)) {
      return "";
    }

    const ariaProperty = parsePropertyFromAria(block);
    if (ariaProperty) {
      const { name, value } = ariaProperty;
      if (!value || value.toLowerCase() === "empty") {
        return "";
      }
      return name ? `${name}: ${value}` : value;
    }

    const raw = stripZeroWidth(block.innerText || "");
    const lines = raw
      .split(/\n+/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (!lines.length) {
      return null;
    }

    const name = extractPropertyName(block) || lines[0];
    let value = lines.length > 1 ? lines.slice(1).join(" ").trim() : "";

    if (!value && lines.length === 1) {
      value = lines[0];
    }

    value = value.replace(/\s+/g, " ").trim();
    if (!value || value.toLowerCase() === "empty") {
      return "";
    }

    if (name && value !== name) {
      if (value.startsWith(name)) {
        value = value.slice(name.length).trim();
      }
    }

    if (!value) {
      return null;
    }

    if (name && value && name !== value) {
      const cleanedName = normalizePropertyName(name);
      return cleanedName ? `${cleanedName}: ${value}` : value;
    }

    return value;
  }

  function extractPropertyName(block) {
    const direct = block.getAttribute?.("data-property-name");
    if (direct) {
      return direct.trim();
    }
    const ancestor = block.closest?.("[data-property-name]");
    if (ancestor) {
      const ancestorName = ancestor.getAttribute?.("data-property-name");
      if (ancestorName) {
        return ancestorName.trim();
      }
    }
    const row = block.closest?.("[role='row'], [data-property-row], .notion-property");
    if (row && row !== block) {
      const rowName = row.querySelector?.(
        "[data-property-name], [class*='property'][class*='name'], [class*='property-name']"
      );
      if (rowName) {
        const text = (rowName.innerText || rowName.textContent || "").trim();
        if (text) {
          return text;
        }
      }
    }
    const sibling = block.previousElementSibling;
    if (sibling) {
      const siblingName =
        sibling.getAttribute?.("data-property-name") ||
        sibling.querySelector?.(
          "[data-property-name], [class*='property'][class*='name'], [class*='property-name']"
        )?.innerText;
      if (siblingName) {
        const cleaned = String(siblingName).trim();
        if (cleaned) {
          return cleaned;
        }
      }
    }
    const nameEl = block.querySelector?.(
      "[data-property-name], [class*='property'][class*='name'], [class*='property-name']"
    );
    if (nameEl) {
      const text = (nameEl.innerText || nameEl.textContent || "").trim();
      if (text) {
        return text;
      }
    }
    const aria = block.getAttribute?.("aria-label");
    if (aria) {
      const parts = aria.split(":");
      if (parts.length > 1) {
        const label = normalizePropertyName(parts[0].trim());
        if (label) {
          return label;
        }
      }
      if (aria.length <= 48 && !/\d/.test(aria)) {
        return normalizePropertyName(aria.trim());
      }
    }
    return "";
  }

  function normalizePropertyName(name) {
    return String(name || "")
      .replace(/\s+(time|date)$/i, "")
      .trim();
  }

  function parsePropertyFromAria(block) {
    const labelSources = [];
    const pushLabel = (el) => {
      if (!el?.getAttribute) {
        return;
      }
      const label = el.getAttribute("aria-label");
      if (label) {
        labelSources.push(label);
      }
    };

    pushLabel(block);
    pushLabel(block.closest?.("[aria-label]"));
    const labelled = block.querySelector?.("[aria-label]");
    if (labelled) {
      pushLabel(labelled);
    }

    for (const label of labelSources) {
      if (!label || !label.includes(":")) {
        continue;
      }
      const parts = label.split(":");
      if (parts.length < 2) {
        continue;
      }
      const name = normalizePropertyName(parts[0].trim());
      const value = parts.slice(1).join(":").trim();
      if (!value) {
        continue;
      }
      return { name, value };
    }

    return null;
  }

  function isDividerBlock(block) {
    if (!block) {
      return false;
    }
    if (block.tagName === "HR" || block.querySelector?.("hr")) {
      return true;
    }
    const separator = block.querySelector?.("[role='separator'], [aria-orientation='horizontal']");
    if (separator) {
      return true;
    }
    const classText = String(block.className || "").toLowerCase();
    if (classText.includes("divider") || classText.includes("separator")) {
      return true;
    }
    const dataText = collectDatasetText(block);
    return dataText.includes("divider") || dataText.includes("separator");
  }

  function findCodeBlock(block) {
    const pre = block.querySelector?.("pre");
    if (pre) {
      return codeBlockToMarkdown(pre);
    }

    const textContent = block.innerText || block.textContent || "";
    const hasLineBreaks = /\\n/.test(textContent);
    const isMonospace = blockHasMonospace(block);
    const likelyCode = isLikelyCodeBlock(block) || (hasLineBreaks && isMonospace);
    if (!likelyCode) {
      return "";
    }

    const { text, language } = extractCodeTextFromBlock(block);
    if (!text) {
      return "";
    }
    if (!hasLineBreaks && !isLikelyCodeBlock(block)) {
      return "";
    }
    return codeBlockFromText(text, language);
  }

  function isLikelyCodeBlock(block) {
    if (!block) {
      return false;
    }
    const classText = String(block.className || "").toLowerCase();
    const dataText = collectDatasetText(block);
    if (classText.includes("code-block") || classText.includes("codeblock")) {
      return true;
    }
    if (dataText.includes("code") && dataText.includes("block")) {
      return true;
    }
    if (block.querySelector?.("[data-language], [data-lang], [class*='language-']")) {
      return true;
    }
    const codeEl = block.querySelector?.("code");
    if (codeEl && /\\n/.test(codeEl.innerText || codeEl.textContent || "")) {
      return true;
    }
    if (block.querySelector?.("textarea")) {
      return true;
    }
    const role = (block.getAttribute?.("role") || "").toLowerCase();
    return role === "textbox" && (classText.includes("code") || dataText.includes("code"));
  }

  function blockHasMonospace(block) {
    if (!block) {
      return false;
    }
    const computed = getComputedStyleSafe(block);
    if (computed && isMonospaceFont(computed.fontFamily)) {
      return true;
    }
    const candidates = block.querySelectorAll?.("code, pre, span, div") || [];
    let checked = 0;
    for (const el of candidates) {
      if (!isVisible(el)) {
        continue;
      }
      const style = getComputedStyleSafe(el);
      if (style && isMonospaceFont(style.fontFamily)) {
        return true;
      }
      checked += 1;
      if (checked >= 10) {
        break;
      }
    }
    return false;
  }

  function extractCodeTextFromBlock(block) {
    const candidates = [];
    const addCandidate = (el, text) => {
      const cleaned = normalizeCodeText(text);
      if (cleaned) {
        candidates.push({ el, text: cleaned });
      }
    };

    const pre = block.querySelector?.("pre");
    if (pre) {
      addCandidate(pre, pre.innerText || pre.textContent || "");
    }
    const codeEl = block.querySelector?.("code");
    if (codeEl && !codeEl.closest("pre")) {
      addCandidate(codeEl, codeEl.innerText || codeEl.textContent || "");
    }
    const textarea = block.querySelector?.("textarea");
    if (textarea) {
      addCandidate(textarea, textarea.value || textarea.innerText || "");
    }
    const editables = block.querySelectorAll?.(
      "[contenteditable='true'], [data-content-editable='true']"
    );
    editables?.forEach((el) => addCandidate(el, el.innerText || el.textContent || ""));

    if (!candidates.length) {
      addCandidate(block, block.innerText || block.textContent || "");
    }

    let best = candidates[0];
    for (const candidate of candidates) {
      if (!best || candidate.text.length > best.text.length) {
        best = candidate;
      }
    }

    const language =
      (best?.el && detectCodeLanguage(best.el)) ||
      detectCodeLanguage(block) ||
      "";

    return { text: best?.text || "", language };
  }

  function codeBlockFromText(text, language) {
    const code = normalizeCodeText(text);
    const backtickRuns = code.match(/`+/g) || [];
    const longestRun = backtickRuns.reduce((max, run) => Math.max(max, run.length), 0);
    const fence = "`".repeat(Math.max(3, longestRun + 1));
    const label = language ? language : "";
    return `${fence}${label}\n${code}\n${fence}`;
  }

  function normalizeCodeText(text) {
    return stripZeroWidth(String(text || ""))
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n")
      .replace(/\n$/, "");
  }

  function codeBlockToMarkdown(pre) {
    const codeEl = pre.querySelector("code") || pre;
    const code = normalizeCodeText(codeEl.innerText || codeEl.textContent || "");
    const language = detectCodeLanguage(pre);
    const backtickRuns = code.match(/`+/g) || [];
    const longestRun = backtickRuns.reduce((max, run) => Math.max(max, run.length), 0);
    const fence = "`".repeat(Math.max(3, longestRun + 1));
    const label = language ? language : "";
    return `${fence}${label}\n${code}\n${fence}`;
  }

  function detectCodeLanguage(pre) {
    const dataLang = pre.getAttribute("data-language") || pre.getAttribute("data-lang");
    if (dataLang) {
      return sanitizeLanguageLabel(dataLang);
    }

    const langEl = pre.querySelector("[class*='language-']");
    if (langEl) {
      const match = Array.from(langEl.classList).find((cls) => cls.startsWith("language-"));
      if (match) {
        return sanitizeLanguageLabel(match.replace("language-", ""));
      }
    }

    return "";
  }

  function sanitizeLanguageLabel(label) {
    const cleaned = label.replace(/[^a-z0-9_+-]/gi, "").toLowerCase();
    if (
      cleaned === "plaintext" ||
      cleaned === "plain_text" ||
      cleaned === "plain" ||
      cleaned === "text"
    ) {
      return "";
    }
    return cleaned;
  }

  function tableToMarkdown(table, rootBlock) {
    const rows = Array.from(table.querySelectorAll("tr"));
    if (!rows.length) {
      return "";
    }

    const rowToCells = (row) =>
      Array.from(row.querySelectorAll("th, td")).map((cell) =>
        inlineMarkdown(cell, rootBlock).trim()
      );

    const allRows = rows.map((row) => rowToCells(row));
    const allCells = allRows.flat().map((cell) => cell.trim());
    if (!allCells.some(Boolean)) {
      return "";
    }

    const headerCells = allRows[0];
    const dividerCells = headerCells.map(() => "---");
    const bodyRows = allRows.slice(1);

    const lines = [
      `| ${headerCells.join(" | ")} |`,
      `| ${dividerCells.join(" | ")} |`
    ];

    for (const cells of bodyRows) {
      lines.push(`| ${cells.join(" | ")} |`);
    }

    return lines.join("\n");
  }

  function blockquoteToMarkdown(quote, rootBlock) {
    const text = inlineMarkdown(quote, rootBlock).trim();
    if (!text) {
      return "";
    }
    return text
      .split(/\n+/)
      .map((line) => `> ${line}`)
      .join("\n");
  }

  function listToMarkdown(list, depth, rootBlock) {
    const items = Array.from(list.children).filter((child) => child.tagName === "LI");
    const isOrdered = list.tagName === "OL";

    return items
      .map((item, index) => {
        const prefix = isOrdered ? `${index + 1}. ` : "- ";
        const content = collectInlineChildrenExceptLists(item, rootBlock)
          .replace(/\n+/g, " ")
          .trim();
        const indent = "    ".repeat(depth);
        let line = `${indent}${prefix}${content}`.trimEnd();
        const nestedLists = Array.from(item.children).filter(
          (child) => child.tagName === "UL" || child.tagName === "OL"
        );
        if (nestedLists.length) {
          const nested = nestedLists.map((nestedList) =>
            listToMarkdown(nestedList, depth + 1, rootBlock)
          );
          line += `\n${nested.join("\n")}`;
        }
        return line;
      })
      .join("\n");
  }

  function imageToMarkdown(image) {
    if (!(image instanceof HTMLImageElement)) {
      return "";
    }
    if (isPageIconImage(image)) {
      return "";
    }
    const src = image.currentSrc || image.src || "";
    if (!src) {
      return "";
    }
    const alt = image.alt ? escapeText(image.alt) : "";
    return `![${alt}](${src})`;
  }

  function isPageIconImage(image) {
    if (!image) {
      return false;
    }
    const selectors = [
      ".notion-page-icon",
      ".notion-page-icon-wrapper",
      ".notion-page-icon-image",
      ".notion-page-cover",
      ".notion-page-header",
      "[data-page-icon]",
      "[data-page-icon-image]",
      "[data-page-cover]",
      "[data-page-header]",
      "[data-icon]",
      "[aria-label*='icon' i]",
      "header"
    ];
    const selector = selectors.join(",");
    if (image.closest?.(selector)) {
      return true;
    }
    const classText = String(image.className || "").toLowerCase();
    if (classText.includes("page-icon") || classText.includes("page-cover")) {
      return true;
    }
    const dataText = collectDatasetText(image);
    if (dataText.includes("page-icon") || dataText.includes("page-cover")) {
      return true;
    }
    const altText = String(image.alt || "").trim();
    const pageTitle = getPageTitleFromDocument();
    if (altText && pageTitle && normalizeComparableText(altText) === normalizeComparableText(pageTitle)) {
      return true;
    }
    const width = image.naturalWidth || image.width || 0;
    const height = image.naturalHeight || image.height || 0;
    if (width && height) {
      const maxDim = Math.max(width, height);
      const minDim = Math.min(width, height);
      if (maxDim <= 160 && maxDim - minDim <= 16) {
        const headerish = image.closest?.(
          "[data-page-header], .notion-page-header, .notion-topbar, header"
        );
        if (headerish) {
          return true;
        }
      }
    }
    return false;
  }

  function inlineMarkdown(node, rootBlock) {
    if (!node) {
      return "";
    }

    if (node.nodeType === Node.TEXT_NODE) {
      if (rootBlock) {
        const parentBlock = node.parentElement?.closest("[data-block-id]");
        if (parentBlock && parentBlock !== rootBlock) {
          return "";
        }
      }
      return escapeText(node.nodeValue || "");
    }

    if (node.nodeType !== Node.ELEMENT_NODE) {
      return "";
    }

    const element = node;
    if (rootBlock && element !== rootBlock && element.hasAttribute("data-block-id")) {
      return "";
    }
    if (!isVisible(element) && element.tagName !== "IMG") {
      return "";
    }

    const format = getInlineFormat(element);
    if (format.code && element.tagName !== "A" && !element.closest("pre")) {
      const codeText = element.textContent || "";
      return wrapInlineCode(codeText);
    }

    switch (element.tagName) {
      case "BR":
        return "\n";
      case "A": {
        const href = element.getAttribute("href") || "";
        let text = collectInlineChildren(element, rootBlock).trim();
        if (format.code) {
          const rawText = stripZeroWidth(element.textContent || "").trim();
          if (rawText) {
            text = wrapInlineCode(rawText);
          } else if (text && !text.includes("`")) {
            text = wrapInlineCode(text);
          }
        } else if (!format.code && text) {
          text = applyInlineFormat(text, format);
        }
        if (!href) {
          return text;
        }
        const normalizedHref = normalizeHref(href, text);
        return `[${text || href}](${normalizedHref})`;
      }
      case "IMG":
        return imageToMarkdown(element);
      case "INPUT":
        if (element.getAttribute("type") === "checkbox") {
          return "";
        }
        return "";
      case "HR":
        return "---";
      case "P":
      case "DIV":
      case "SPAN":
      case "SECTION":
      case "ARTICLE":
      case "HEADER":
      case "FOOTER":
      case "MAIN":
      case "LI":
      case "BLOCKQUOTE":
      default:
        return applyInlineFormat(collectInlineChildren(element, rootBlock), format);
    }
  }

  function getInlineFormat(element) {
    const format = { bold: false, italic: false, strike: false, code: false };
    if (!element) {
      return format;
    }

    const tag = element.tagName;
    if (tag === "STRONG" || tag === "B") {
      format.bold = true;
    }
    if (tag === "EM" || tag === "I") {
      format.italic = true;
    }
    if (tag === "S" || tag === "DEL" || tag === "STRIKE") {
      format.strike = true;
    }
    if (tag === "CODE") {
      format.code = true;
    }

    const isInline = isInlineElementTag(tag);
    const classText = String(element.className || "").toLowerCase();
    const dataText = collectDatasetText(element);
    const styleText = String(element.getAttribute("style") || "").toLowerCase();

    if (isInline && !format.code) {
      if (/inline[-_ ]?code/.test(`${classText} ${dataText}`)) {
        format.code = true;
      }
    }

    if (isInline && !format.bold) {
      if (classText.includes("bold") || dataText.includes("bold")) {
        format.bold = true;
      } else if (/font-weight:\s*(bold|[6-9]\d{2})/.test(styleText)) {
        format.bold = true;
      }
    }

    if (isInline && !format.italic) {
      if (classText.includes("italic") || dataText.includes("italic")) {
        format.italic = true;
      } else if (styleText.includes("font-style: italic")) {
        format.italic = true;
      }
    }

    if (isInline && !format.strike) {
      if (classText.includes("strike") || classText.includes("strikethrough")) {
        format.strike = true;
      } else if (dataText.includes("strike")) {
        format.strike = true;
      } else if (styleText.includes("line-through")) {
        format.strike = true;
      }
    }

    if (isInline && (!format.bold || !format.italic || !format.strike || !format.code)) {
      const computed = getComputedStyleSafe(element);
      if (computed) {
        if (!format.bold && isBoldWeight(computed.fontWeight)) {
          format.bold = true;
        }
        if (!format.italic && computed.fontStyle === "italic") {
          format.italic = true;
        }
        if (!format.strike && String(computed.textDecorationLine || "").includes("line-through")) {
          format.strike = true;
        }
        if (!format.code && isMonospaceFont(computed.fontFamily)) {
          format.code = true;
        }
      }
    }

    return format;
  }

  function applyInlineFormat(text, format) {
    if (!text) {
      return "";
    }
    let result = text;
    if (format.bold) {
      result = `**${result}**`;
    }
    if (format.italic) {
      result = `*${result}*`;
    }
    if (format.strike) {
      result = `~~${result}~~`;
    }
    return result;
  }

  function normalizeHref(href, text) {
    if (!href) {
      return "";
    }
    const cleanedHref = href.trim();
    const textValue = String(text || "").replace(/[`*_~]/g, "").trim();
    if (!textValue) {
      return cleanedHref;
    }
    const withoutProtocol = cleanedHref.replace(/^https?:\/\//i, "");
    if (cleanedHref.endsWith("/") && withoutProtocol.replace(/\/$/, "") === textValue) {
      return cleanedHref.replace(/\/$/, "");
    }
    return cleanedHref;
  }

  function isInlineElementTag(tag) {
    return (
      tag === "SPAN" ||
      tag === "A" ||
      tag === "B" ||
      tag === "STRONG" ||
      tag === "EM" ||
      tag === "I" ||
      tag === "S" ||
      tag === "DEL" ||
      tag === "STRIKE" ||
      tag === "CODE"
    );
  }

  function getComputedStyleSafe(element) {
    try {
      return window.getComputedStyle(element);
    } catch (error) {
      return null;
    }
  }

  function isBoldWeight(weight) {
    const numeric = Number.parseInt(weight, 10);
    if (Number.isFinite(numeric)) {
      return numeric >= 600;
    }
    return String(weight || "").toLowerCase().includes("bold");
  }

  function isMonospaceFont(fontFamily) {
    const family = String(fontFamily || "").toLowerCase();
    return /monospace|sfmono|menlo|monaco|consolas|courier|source code|inconsolata/.test(
      family
    );
  }

  function collectInlineChildren(element, rootBlock) {
    const parts = [];
    element.childNodes.forEach((child) => {
      const part = inlineMarkdown(child, rootBlock);
      if (part) {
        parts.push(part);
      }
    });
    return parts.join("");
  }

  function collectInlineChildrenExceptLists(element, rootBlock) {
    const parts = [];
    element.childNodes.forEach((child) => {
      if (
        child.nodeType === Node.ELEMENT_NODE &&
        (child.tagName === "UL" || child.tagName === "OL")
      ) {
        return;
      }
      const part = inlineMarkdown(child, rootBlock);
      if (part) {
        parts.push(part);
      }
    });
    return parts.join("");
  }

  function normalizeInlineWhitespace(text) {
    return String(text || "")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n[ \t]+/g, "\n")
      .replace(/[ \t]{2,}/g, " ");
  }

  function escapeText(text) {
    return stripZeroWidth(String(text))
      .replace(/\\/g, "\\\\")
      .replace(/`/g, "\\`")
      .replace(/\*/g, "\\*")
      .replace(/_/g, "\\_")
      .replace(/\[/g, "\\[")
      .replace(/\]/g, "\\]");
  }

  function wrapInlineCode(text) {
    const cleaned = stripZeroWidth(String(text)).replace(/\n+/g, " ").trim();
    if (!cleaned) {
      return "";
    }
    const tickCount = (cleaned.match(/`+/g) || []).reduce((max, run) => Math.max(max, run.length), 0);
    const ticks = "`".repeat(Math.max(1, tickCount + 1));
    return `${ticks}${cleaned}${ticks}`;
  }

  function stripZeroWidth(text) {
    return String(text || "").replace(/[\u200B-\u200D\uFEFF\u2060]/g, "");
  }

  function stripTopPropertyPlaceholders(markdown) {
    const lines = String(markdown || "").split("\n");
    const firstSectionIndex = lines.findIndex((line, index) => index > 0 && /^##\s+/.test(line));
    if (firstSectionIndex === -1) {
      return markdown;
    }

    const titleIndex = lines.findIndex((line) => /^#\s+/.test(line));
    if (titleIndex === -1 || titleIndex >= firstSectionIndex) {
      return markdown;
    }

    const beforeSections = lines.slice(0, firstSectionIndex);
    const between = beforeSections.slice(titleIndex + 1);
    const hadEmpty = between.some(isEmptyPlaceholderLine);
    const cleanedBetween = between.filter((line) => !isEmptyPlaceholderLine(line));

    const hasDateLine = cleanedBetween.some(looksLikeCreatedDateLine);
    if (hadEmpty || hasDateLine) {
      for (let i = 0; i < cleanedBetween.length; i += 1) {
        const line = cleanedBetween[i];
        if (looksLikeCreatedDateLine(line) && !/created:/i.test(line)) {
          cleanedBetween[i] = `Created: ${line.trim()}`;
          break;
        }
      }
    }

    const filteredBetween =
      hadEmpty || hasDateLine
        ? cleanedBetween.filter((line) => !isPageIconMarkdownImage(line))
        : cleanedBetween;

    const rebuilt = [
      ...beforeSections.slice(0, titleIndex + 1),
      ...filteredBetween,
      ...lines.slice(firstSectionIndex)
    ];

    return rebuilt.join("\n");
  }

  function isEmptyPlaceholderLine(line) {
    return String(line || "").trim().toLowerCase() === "empty";
  }

  function looksLikeCreatedDateLine(line) {
    const trimmed = String(line || "").trim();
    if (!trimmed || /created:/i.test(trimmed)) {
      return false;
    }
    const month =
      "(January|February|March|April|May|June|July|August|September|October|November|December)";
    const pattern = new RegExp(
      `^${month}\\s+\\d{1,2},\\s+\\d{4}(\\s+\\d{1,2}:\\d{2}(\\s*(AM|PM))?)?$`,
      "i"
    );
    return pattern.test(trimmed);
  }

  function isPageIconMarkdownImage(line) {
    const match = String(line || "").trim().match(/^!\[[^\]]*\]\(([^)]+)\)/);
    if (!match) {
      return false;
    }
    const url = match[1] || "";
    if (!url) {
      return false;
    }
    if (/userId=/i.test(url)) {
      return true;
    }
    if (/notion\.so\/image\//i.test(url) && /cache=/i.test(url) && /width=/i.test(url)) {
      return true;
    }
    return false;
  }

  function normalizeMarkdown(markdown) {
    let cleaned = markdown
      .replace(/\r\n/g, "\n")
      .replace(/[\u200B-\u200D\uFEFF\u2060]/g, "")
      .replace(/[ \t]+\n/g, "\n");

    cleaned = stripTopPropertyPlaceholders(cleaned);

    return cleaned
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  async function copyToClipboard(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (error) {
      return fallbackCopy(text);
    }
  }

  function fallbackCopy(text) {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.top = "-1000px";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (error) {
      ok = false;
    }
    textarea.remove();
    return ok;
  }
})();
