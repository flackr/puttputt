/**
 * Lightweight, zero-dependency incremental DOM morpher.
 *
 * Updates ONLY the exact nodes, attributes, and text values that actually
 * changed instead of replacing `innerHTML` wholesale. Existing DOM element
 * instances (including focused inputs, open `<select>` dropdowns, active range
 * sliders, scroll containers, and active touch targets) are preserved in-place.
 */

const NODE_ELEMENT = 1;
const NODE_TEXT = 3;
const NODE_COMMENT = 8;

function getElementKey(node: Node): string | null {
  if (node.nodeType !== NODE_ELEMENT) return null;
  const el = node as Element;
  return el.getAttribute('data-key') || el.id || null;
}

function isFocused(el: Element): boolean {
  const doc = el.ownerDocument;
  return Boolean(doc && doc.activeElement === el);
}

function syncElementAttributes(cur: Element, next: Element): void {
  const isTouchPadArmed =
    (cur.id === 'touch-putt-pad' && cur.classList.contains('armed')) ||
    (cur.id === 'desktop-putt-btn' && cur.hasAttribute('data-touch-armed'));

  // Remove stale attributes
  const curAttrs = cur.attributes;
  for (let i = curAttrs.length - 1; i >= 0; i--) {
    const name = curAttrs[i].name;
    if (name === 'open' && cur.tagName === 'DETAILS') {
      continue;
    }
    if (name === 'data-touch-armed' && isTouchPadArmed) {
      continue;
    }
    if (!next.hasAttribute(name)) {
      cur.removeAttribute(name);
    }
  }

  // Add or update changed attributes
  const nextAttrs = next.attributes;
  for (let i = 0; i < nextAttrs.length; i++) {
    const { name, value } = nextAttrs[i];
    if (name === 'class' && isTouchPadArmed) {
      const nextVal = value.includes('armed') ? value : `${value} armed`;
      if (cur.getAttribute('class') !== nextVal) {
        cur.setAttribute('class', nextVal);
      }
      continue;
    }
    if (name === 'value' && cur.tagName === 'INPUT' && isFocused(cur)) {
      continue;
    }
    if (cur.getAttribute(name) !== value) {
      cur.setAttribute(name, value);
    }
  }
}

function syncFormProperties(cur: Element, next: Element): void {
  const tag = cur.tagName;

  if (tag === 'INPUT') {
    const curInput = cur as HTMLInputElement;
    const type = (next.getAttribute('type') || 'text').toLowerCase();

    if (type === 'checkbox' || type === 'radio') {
      const wantChecked = next.hasAttribute('checked');
      if (curInput.checked !== wantChecked) {
        curInput.checked = wantChecked;
      }
    } else if (type !== 'file') {
      // Never clobber an input while the user is actively typing or dragging it
      if (!isFocused(curInput)) {
        const wantVal = next.getAttribute('value') ?? '';
        if (curInput.value !== wantVal) {
          curInput.value = wantVal;
        }
      }
    }
    return;
  }

  if (tag === 'TEXTAREA') {
    const curArea = cur as HTMLTextAreaElement;
    if (!isFocused(curArea)) {
      const wantVal = next.textContent ?? '';
      if (curArea.value !== wantVal) {
        curArea.value = wantVal;
      }
    }
    return;
  }

  if (tag === 'SELECT') {
    const curSelect = cur as HTMLSelectElement;
    if (!isFocused(curSelect)) {
      const nextOptions = next.querySelectorAll('option');
      let desiredValue: string | null = null;
      for (let i = 0; i < nextOptions.length; i++) {
        if (nextOptions[i].hasAttribute('selected')) {
          desiredValue =
            nextOptions[i].getAttribute('value') ??
            nextOptions[i].textContent ??
            '';
          break;
        }
      }
      if (desiredValue === null && nextOptions.length > 0) {
        desiredValue =
          nextOptions[0].getAttribute('value') ??
          nextOptions[0].textContent ??
          '';
      }
      if (desiredValue !== null && curSelect.value !== desiredValue) {
        curSelect.value = desiredValue;
      }
    }
    return;
  }

  if (tag === 'OPTION') {
    const curOpt = cur as HTMLOptionElement;
    const parentSelect = curOpt.parentElement;
    if (!parentSelect || !isFocused(parentSelect)) {
      const wantSelected = next.hasAttribute('selected');
      if (curOpt.selected !== wantSelected) {
        curOpt.selected = wantSelected;
      }
    }
  }
}

function morphElement(cur: Element, next: Element): void {
  syncElementAttributes(cur, next);

  // Preserve live swipe label on touch pad / touchscreen desktop putt button while finger is down
  const preserveTouchPadText =
    (cur.id === 'touch-putt-pad' && cur.classList.contains('armed')) ||
    (cur.id === 'desktop-putt-btn' && cur.hasAttribute('data-touch-armed'));

  if (!preserveTouchPadText && cur.tagName !== 'TEXTAREA') {
    morphChildren(cur, next);
  }

  syncFormProperties(cur, next);
}

function morphNode(cur: Node, next: Node): void {
  if (cur.nodeType === NODE_TEXT && next.nodeType === NODE_TEXT) {
    if (cur.nodeValue !== next.nodeValue) {
      cur.nodeValue = next.nodeValue;
    }
    return;
  }

  if (cur.nodeType === NODE_COMMENT && next.nodeType === NODE_COMMENT) {
    if (cur.nodeValue !== next.nodeValue) {
      cur.nodeValue = next.nodeValue;
    }
    return;
  }

  if (cur.nodeType === NODE_ELEMENT && next.nodeType === NODE_ELEMENT) {
    morphElement(cur as Element, next as Element);
  }
}

function canReuseNode(cur: Node, next: Node): boolean {
  if (cur.nodeType !== next.nodeType) return false;
  if (cur.nodeType !== NODE_ELEMENT) return true;
  const curEl = cur as Element;
  const nextEl = next as Element;
  if (curEl.tagName !== nextEl.tagName) return false;
  const curKey = getElementKey(curEl);
  const nextKey = getElementKey(nextEl);
  return curKey === nextKey;
}

/**
 * Incrementally patches `curParent.childNodes` to match `nextParent.childNodes`
 * while preserving existing matched DOM nodes in-place.
 */
export function morphChildren(curParent: ParentNode, nextParent: ParentNode): void {
  const nextChildren = Array.from(nextParent.childNodes);
  const nextKeys = new Set<string>();
  for (let i = 0; i < nextChildren.length; i++) {
    const k = getElementKey(nextChildren[i]);
    if (k) nextKeys.add(k);
  }

  // Remove keyed existing nodes that no longer exist in `nextParent` BEFORE
  // aligning remaining siblings, so surviving siblings never get moved unnecessarily!
  const keyedExisting = new Map<string, Element>();
  for (let i = curParent.childNodes.length - 1; i >= 0; i--) {
    const child = curParent.childNodes[i];
    const key = getElementKey(child);
    if (key) {
      if (!nextKeys.has(key)) {
        curParent.removeChild(child);
      } else if (!keyedExisting.has(key)) {
        keyedExisting.set(key, child as Element);
      }
    }
  }

  for (let i = 0; i < nextChildren.length; i++) {
    const nextChild = nextChildren[i];
    const curAtIndex: Node | null = curParent.childNodes[i] ?? null;
    const nextKey = getElementKey(nextChild);

    if (nextKey && keyedExisting.has(nextKey)) {
      const matched = keyedExisting.get(nextKey)!;
      keyedExisting.delete(nextKey);
      if (matched.tagName === (nextChild as Element).tagName) {
        if (matched !== curAtIndex) {
          curParent.insertBefore(matched, curAtIndex);
        }
        morphNode(matched, nextChild);
        continue;
      }
    }

    if (curAtIndex && canReuseNode(curAtIndex, nextChild)) {
      const reusedKey = getElementKey(curAtIndex);
      if (reusedKey) keyedExisting.delete(reusedKey);
      morphNode(curAtIndex, nextChild);
      continue;
    }

    // Look ahead for a matching unkeyed element before replacing/inserting,
    // so inserting a banner or conditional element doesn't recreate siblings
    let inserted = false;
    if (!nextKey && curAtIndex) {
      const curKey = getElementKey(curAtIndex);
      if (curKey && keyedExisting.has(curKey)) {
        // The node sitting at `curAtIndex` is a keyed sibling that belongs later;
        // insert `nextChild` cleanly before it without disturbing the keyed node!
        curParent.insertBefore(nextChild, curAtIndex);
        inserted = true;
      }
    }

    if (!inserted) {
      curParent.insertBefore(nextChild, curAtIndex);
    }
  }

  // Remove any leftover trailing nodes no longer in `nextParent`
  while (curParent.childNodes.length > nextChildren.length) {
    const last = curParent.lastChild;
    if (!last) break;
    curParent.removeChild(last);
  }
}

/**
 * Parses `html` into an offscreen `<template>` and incrementally morphs `root`
 * so only changed nodes, attributes, and text are touched.
 */
export function morphHtml(root: HTMLElement, html: string): void {
  const doc = root.ownerDocument;
  const tpl = doc.createElement('template');
  tpl.innerHTML = html;
  morphChildren(root, tpl.content);
}
