/**
 * Runs every generated tool script (src/data/tools/) against a small stand-in for the page: loads
 * clean, a blank field prices nothing, and a failed copy says so.
 *
 * No DOM in this suite (node environment). FakePage knows only what the scripts use: the page's
 * elements by id, the text a script writes, and input events. Layout and real clicks need a browser.
 */
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { TOOLS, loadTool } from "../registry";
import { mountTool } from "../runtime";

class FakeElement {
  value = "";
  checked = false;
  hidden = false;
  disabled = false;
  className = "";
  href = "";
  id = "";
  /** The page's own markup until a script writes here. */
  written = false;
  children: FakeElement[] = [];
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
  private text = "";
  private listeners: Array<[string, (e: unknown) => unknown]> = [];
  constructor(readonly tag: string, text = "") {
    this.text = text;
  }
  get textContent(): string {
    return this.text + this.children.map((c) => c.textContent).join(" ");
  }
  set textContent(v: unknown) {
    this.written = true;
    this.children = [];
    this.text = String(v);
  }
  get innerHTML(): string {
    return this.text;
  }
  set innerHTML(v: unknown) {
    this.textContent = String(v).replace(/<[^>]*>/g, " ");
  }
  get firstChild(): FakeElement {
    return this.children[0] ?? new FakeElement("#text");
  }
  get options(): FakeElement[] {
    return this.children;
  }
  get tBodies(): FakeElement[] {
    return [new FakeElement("tbody")];
  }
  append(...nodes: Array<FakeElement | string>): void {
    this.written = true;
    this.children.push(...nodes.map((n) => (typeof n === "string" ? new FakeElement("#text", n) : n)));
  }
  appendChild(node: FakeElement): FakeElement {
    this.append(node);
    return node;
  }
  add(node: FakeElement): void {
    this.append(node);
  }
  replaceChildren(...nodes: Array<FakeElement | string>): void {
    this.textContent = "";
    this.append(...nodes);
  }
  remove(): void {}
  select(): void {}
  setAttribute(): void {}
  removeAttribute(): void {}
  getAttribute(): null {
    return null;
  }
  querySelector(): FakeElement {
    return new FakeElement("div");
  }
  querySelectorAll(): FakeElement[] {
    return [];
  }
  closest(): FakeElement {
    return new FakeElement("div");
  }
  addEventListener(type: string, fn: (e: unknown) => unknown): void {
    this.listeners.push([type, fn]);
  }
  fire(type: string): void {
    for (const [t, fn] of this.listeners) if (t === type) fn({ target: this, preventDefault() {} });
  }
}

const attr = (attrs: string, name: string): string | undefined => new RegExp(`\\s${name}="([^"]*)"`).exec(attrs)?.[1];

async function openTool(slug: string) {
  const tool = await loadTool(slug);
  if (!tool) throw new Error(`no tool ${slug}`);
  const elements: Array<{ el: FakeElement; attrs: string }> = [];
  for (const [, tag, attrs] of tool.bodyHtml.matchAll(/<([a-z][a-z0-9]*)((?:"[^"]*"|[^">])*)>/g)) {
    const el = new FakeElement(tag);
    el.id = attr(attrs, "id") ?? "";
    el.value = attr(attrs, "value") ?? "";
    el.checked = /\schecked\b/.test(attrs);
    for (const [, name, value] of attrs.matchAll(/\sdata-([a-z]+)="([^"]*)"/g)) el.dataset[name] = value;
    elements.push({ el, attrs });
  }
  const byId = new Map(elements.filter(({ el }) => el.id).map(({ el }) => [el.id, el]));
  if (tool.faqLd) byId.set("faq-ld", new FakeElement("script", JSON.stringify(tool.faqLd)));

  const clipboard = { writeText: vi.fn<(text: string) => Promise<void>>(() => Promise.resolve()) };
  const execCommand = vi.fn(() => false);
  const document = {
    body: new FakeElement("body"),
    activeElement: null,
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: (tag: string) => new FakeElement(tag),
    createTextNode: (text: string) => new FakeElement("#text", text),
    createDocumentFragment: () => new FakeElement("#fragment"),
    execCommand,
    addEventListener() {},
    querySelector(selector: string): FakeElement | null {
      const id = /^#([\w-]+)$/.exec(selector);
      if (id) return byId.get(id[1]) ?? null;
      const radio = /^input\[name="(\w+)"\](?::checked|\[value="(\w+)"\])$/.exec(selector);
      if (!radio) return new FakeElement("div");
      const group = elements.filter(({ attrs }) => attr(attrs, "name") === radio[1]).map(({ el }) => el);
      return group.find((el) => (radio[2] ? el.value === radio[2] : el.checked)) ?? null;
    },
    querySelectorAll: () => [] as FakeElement[],
  };
  const win = {
    isSecureContext: true,
    location: { search: "", hash: "" },
    matchMedia: () => ({ matches: false }),
    addEventListener() {},
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
  };
  const context = vm.createContext({
    window: win,
    document,
    navigator: { clipboard },
    location: win.location,
    localStorage: { getItem: () => null, setItem() {} },
    matchMedia: win.matchMedia,
    URLSearchParams,
    Option: function Option(text: string, value: string) {
      return Object.assign(new FakeElement("option", text), { value });
    },
  });
  mountTool({
    win,
    script: tool.script,
    data: tool.data,
    insertScript: ({ id, type, text }) => {
      if (type) byId.set(id ?? "", new FakeElement("script", text));
      else vm.runInContext(text, context);
      return () => {};
    },
  });

  const el = (id: string): FakeElement => {
    const found = byId.get(id);
    if (!found) throw new Error(`${slug} has no #${id}`);
    return found;
  };
  return {
    clipboard,
    execCommand,
    el,
    text: (...ids: string[]) => ids.map((id) => el(id).textContent.trim()).join(" ").trim(),
    type: (id: string, value: string) => {
      el(id).value = value;
      el(id).fire("input");
    },
    /** What the script has written, element by element. */
    written: () => [...byId.values()].filter((e) => e.written && e.tag !== "script").map((e) => `#${e.id}: ${e.textContent}`),
    /** The page was left: its elements are gone, but a promise can still settle. */
    leave: () => byId.clear(),
  };
}

describe("every tool", () => {
  it.each(TOOLS.map((t) => t.slug))("%s loads and writes no broken figure", async (slug) => {
    const page = await openTool(slug);
    const written = page.written();
    expect(written.length).toBeGreaterThan(0);
    for (const line of written) expect(line).not.toMatch(/\bNaN\b|\bundefined\b|\bInfinity\b|\bnull\b|\[object |\$(?=[a-z)]|$)|Loading/);
  });
});

describe("a blank field is a question, not a default", () => {
  it.each([
    { slug: "compare-nearby-airports-parking", field: "days", prompt: "verdict", says: "Type your trip length to compare.", figures: ["airports"] },
    { slug: "train-bus-or-park-at-the-airport", field: "travelers", prompt: "headline", says: "Type your number of travelers to compare.", figures: ["bars", "be", "quote"] },
    { slug: "airport-trip-cost-calculator", field: "travelers", prompt: "headline", says: "Type your number of travelers to see the cost.", figures: ["f-total", "f-person", "f-day", "stacks", "compare"] },
    { slug: "hotel-night-before-flight", field: "days", prompt: "verdict", says: "Type your days parked to compare.", figures: ["wakeA", "wakeB", "costA", "costB", "how"] },
    { slug: "hotel-night-before-flight", field: "drive", prompt: "verdict", says: "Type your drive time to compare.", figures: ["wakeA", "wakeB", "costA", "costB", "how"] },
    { slug: "hotel-night-before-flight", field: "ready", prompt: "verdict", says: "Type your time to get ready to compare.", figures: ["wakeA", "wakeB", "costA", "costB", "how"] },
    { slug: "hotel-night-before-flight", field: "flight", prompt: "verdict", says: "Type your flight time to compare.", figures: ["wakeA", "wakeB", "costA", "costB", "how"] },
    { slug: "when-to-leave-for-the-airport", field: "dep", prompt: "head", says: "Type your flight departure time to see when to leave.", figures: ["headsub", "tl", "warns"] },
    { slug: "when-to-leave-for-the-airport", field: "drive", prompt: "head", says: "Type your drive time to see when to leave.", figures: ["headsub", "tl", "warns"] },
    { slug: "when-to-leave-for-the-airport", field: "sec", prompt: "head", says: "Type your security time to see when to leave.", figures: ["headsub", "tl", "warns"] },
    { slug: "when-to-leave-for-the-airport", field: "buf", prompt: "head", says: "Type your shuttle buffer to see when to leave.", figures: ["headsub", "tl", "warns"] },
  ])("$slug: $field", async ({ slug, field, prompt, says, figures }) => {
    const page = await openTool(slug);
    const [typed, answer, detail] = [page.el(field).value, page.text(prompt), page.text(...figures)];
    expect(typed).not.toBe("");
    expect(answer).toMatch(/\d/);
    expect(detail).toMatch(/\d/);

    page.type(field, "");
    expect(page.text(prompt)).toBe(says);
    expect(page.text(...figures)).not.toMatch(/\d/);

    page.type(field, typed);
    expect(page.text(prompt)).toBe(answer);
    expect(page.text(...figures)).toBe(detail);
  });
});

describe("the copy button", () => {
  const COPY = [
    ["airport-ev-charging-parking", "copy-status"],
    ["airport-parking-checklist", "msg"],
    ["airport-parking-cost-calculator", "copy-status"],
    ["airport-tipping-calculator", "copy-status"],
    ["airport-trip-cost-calculator", "copy-status"],
    ["long-term-airport-parking-cost", "copy-status"],
    ["when-to-leave-for-the-airport", "copied"],
  ] as const;
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const denied = () => Promise.reject(new Error("NotAllowedError"));

  it.each(COPY)("%s: says it copied only when it did", async (slug, status) => {
    const page = await openTool(slug);
    page.el("copy").fire("click");
    await settle();
    expect(page.clipboard.writeText.mock.calls[0][0]).not.toBe("");
    expect(page.text(status)).toMatch(/^(Plan )?copied\.?$/i);

    page.clipboard.writeText.mockImplementation(denied);
    page.el("copy").fire("click");
    await settle();
    expect(page.text(status)).toMatch(/^Copy (failed|was blocked)/);
  });

  it.each(COPY)("%s: leaving the page mid-copy leaves no unhandled rejection", async (slug) => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      for (const result of [() => Promise.resolve(), denied]) {
        const page = await openTool(slug);
        page.clipboard.writeText.mockImplementation(result);
        page.el("copy").fire("click");
        page.leave();
        await settle();
        await settle();
      }
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(unhandled).toEqual([]);
  });
});
