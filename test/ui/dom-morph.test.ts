import { describe, expect, it } from '@jest/globals';
import { morphChildren } from '../../src/ui/dom-morph.ts';

class FakeTextNode {
  readonly nodeType = 3;
  nodeValue: string;
  parentNode: FakeElement | null = null;
  constructor(text: string) {
    this.nodeValue = text;
  }
}

class FakeDoc {
  activeElement: FakeElement | null = null;
}

class FakeElement {
  readonly nodeType = 1;
  readonly tagName: string;
  readonly ownerDocument: FakeDoc;
  readonly childNodes: Array<FakeElement | FakeTextNode> = [];
  parentNode: FakeElement | null = null;
  private readonly attrs = new Map<string, string>();
  checked = false;
  value = '';
  selected = false;

  constructor(
    tagName: string,
    ownerDocument: FakeDoc,
    attrs: Record<string, string> = {},
    children: Array<FakeElement | FakeTextNode | string> = []
  ) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
    for (const [k, v] of Object.entries(attrs)) {
      this.attrs.set(k, v);
    }
    if ('checked' in attrs) this.checked = true;
    if ('value' in attrs) this.value = attrs.value;
    if ('selected' in attrs) this.selected = true;
    for (const ch of children) {
      const node = typeof ch === 'string' ? new FakeTextNode(ch) : ch;
      node.parentNode = this;
      this.childNodes.push(node);
    }
  }

  get id(): string {
    return this.attrs.get('id') ?? '';
  }

  get parentElement(): FakeElement | null {
    return this.parentNode;
  }

  get lastChild(): FakeElement | FakeTextNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get classList() {
    return {
      contains: (cls: string) =>
        (this.attrs.get('class') ?? '').split(/\s+/).includes(cls),
    };
  }

  get attributes(): Array<{ name: string; value: string }> {
    return Array.from(this.attrs.entries()).map(([name, value]) => ({
      name,
      value,
    }));
  }

  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? this.attrs.get(name)! : null;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  get textContent(): string {
    return this.childNodes
      .map((n) => (n instanceof FakeTextNode ? n.nodeValue : n.textContent))
      .join('');
  }

  querySelectorAll(tag: string): FakeElement[] {
    const upper = tag.toUpperCase();
    const out: FakeElement[] = [];
    const visit = (el: FakeElement) => {
      for (const ch of el.childNodes) {
        if (ch instanceof FakeElement) {
          if (ch.tagName === upper) out.push(ch);
          visit(ch);
        }
      }
    };
    visit(this);
    return out;
  }

  insertBefore(
    node: FakeElement | FakeTextNode,
    ref: FakeElement | FakeTextNode | null
  ): FakeElement | FakeTextNode {
    if (node.parentNode) {
      node.parentNode.removeChild(node);
    }
    node.parentNode = this;
    if (!ref) {
      this.childNodes.push(node);
    } else {
      const idx = this.childNodes.indexOf(ref);
      if (idx < 0) {
        this.childNodes.push(node);
      } else {
        this.childNodes.splice(idx, 0, node);
      }
    }
    return node;
  }

  removeChild(node: FakeElement | FakeTextNode): FakeElement | FakeTextNode {
    const idx = this.childNodes.indexOf(node);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      node.parentNode = null;
    }
    return node;
  }
}

describe('Incremental DOM morpher (morphChildren)', () => {
  it('preserves existing control instances, focus, and open dropdown values while patching only changed nodes', () => {
    const doc = new FakeDoc();
    const el = (
      tag: string,
      attrs: Record<string, string> = {},
      children: Array<FakeElement | FakeTextNode | string> = []
    ) => new FakeElement(tag, doc, attrs, children);

    const root = el('div', {}, [
      el('div', { class: 'banner', 'data-key': 'status-banner' }, ['Hello']),
      el('aside', { class: 'clubhouse-panel', 'data-key': 'clubhouse-panel' }, [
        el('select', { id: 'active-room-course' }, [
          el('option', { value: 'c1', selected: '' }, ['Course 1']),
          el('option', { value: 'c2' }, ['Course 2']),
        ]),
        el('input', {
          id: 'active-room-collisions',
          type: 'checkbox',
        }),
        el('input', { id: 'join-code-input', type: 'text', value: 'AB' }),
        el('div', { class: 'stack-sm' }, [
          el('div', { class: 'player-row', 'data-key': 'player-alice' }, [
            'Alice',
          ]),
        ]),
      ]),
    ]);

    const originalPanel = root.childNodes[1] as FakeElement;
    const originalSelect = originalPanel.childNodes[0] as FakeElement;
    const originalCheckbox = originalPanel.childNodes[1] as FakeElement;
    const originalInput = originalPanel.childNodes[2] as FakeElement;
    const originalAliceRow = (originalPanel.childNodes[3] as FakeElement)
      .childNodes[0] as FakeElement;

    // Simulate user typing into the text input while focused
    doc.activeElement = originalInput;
    originalInput.value = 'ABC123';

    // Next render: banner dismissed, collisions toggled on, Bob joins room
    const nextTree = el('div', {}, [
      el('aside', { class: 'clubhouse-panel', 'data-key': 'clubhouse-panel' }, [
        el('select', { id: 'active-room-course' }, [
          el('option', { value: 'c1' }, ['Course 1']),
          el('option', { value: 'c2', selected: '' }, ['Course 2']),
        ]),
        el('input', {
          id: 'active-room-collisions',
          type: 'checkbox',
          checked: '',
        }),
        el('input', { id: 'join-code-input', type: 'text', value: 'AB' }),
        el('div', { class: 'stack-sm' }, [
          el('div', { class: 'player-row', 'data-key': 'player-alice' }, [
            'Alice',
          ]),
          el('div', { class: 'player-row', 'data-key': 'player-bob' }, ['Bob']),
        ]),
      ]),
    ]);

    morphChildren(
      root as unknown as ParentNode,
      nextTree as unknown as ParentNode
    );

    // Banner removed cleanly; panel, select, checkbox, input & Alice row are the EXACT same instances!
    expect(root.childNodes.length).toBe(1);
    expect(root.childNodes[0]).toBe(originalPanel);
    expect(originalPanel.childNodes[0]).toBe(originalSelect);
    expect(originalPanel.childNodes[1]).toBe(originalCheckbox);
    expect(originalPanel.childNodes[2]).toBe(originalInput);

    // Unfocused select & checkbox synced cleanly
    expect(originalSelect.value).toBe('c2');
    expect(originalCheckbox.checked).toBe(true);

    // Focused text input kept the user's live typed text without clobbering
    expect(originalInput.value).toBe('ABC123');

    // Player list kept Alice's exact DOM node and only appended Bob
    const stack = originalPanel.childNodes[3] as FakeElement;
    expect(stack.childNodes.length).toBe(2);
    expect(stack.childNodes[0]).toBe(originalAliceRow);
    expect((stack.childNodes[1] as FakeElement).textContent).toBe('Bob');
  });

  it('preserves a focused color input in-place without clobbering its value attribute when a reset sibling appears', () => {
    const doc = new FakeDoc();
    const el = (
      tag: string,
      attrs: Record<string, string> = {},
      children: Array<FakeElement | string> = []
    ) => new FakeElement(tag, doc, attrs, children);

    const root = el('div', {}, [
      el('input', {
        'data-key': 'sel-color-input',
        type: 'color',
        value: '#22c55e',
      }),
    ]);
    const colorInput = root.childNodes[0] as FakeElement;
    doc.activeElement = colorInput;
    colorInput.value = '#ff0000';

    const nextTree = el('div', {}, [
      el('input', {
        'data-key': 'sel-color-input',
        type: 'color',
        value: '#ef4444',
      }),
      el('button', { 'data-key': 'sel-color-reset' }, ['↺']),
    ]);

    morphChildren(
      root as unknown as ParentNode,
      nextTree as unknown as ParentNode
    );

    expect(root.childNodes.length).toBe(2);
    expect(root.childNodes[0]).toBe(colorInput);
    expect(colorInput.value).toBe('#ff0000');
    expect(colorInput.getAttribute('value')).toBe('#22c55e');

    // Once blurred, the color input syncs cleanly to the updated value
    doc.activeElement = null;
    morphChildren(
      root as unknown as ParentNode,
      nextTree as unknown as ParentNode
    );
    expect(colorInput.value).toBe('#ef4444');
    expect(colorInput.getAttribute('value')).toBe('#ef4444');
  });
});
