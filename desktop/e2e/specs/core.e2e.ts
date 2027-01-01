import { $, browser, expect } from "@wdio/globals";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { pdfFixtureBytes, type PdfFixture } from "../pdf-fixtures";
import { waitForSavedImport } from "../import-history";
import { isStaleElementResult } from "../protocol-errors";

interface ViewerSnapshot {
  filename: string;
  page: number;
  zoom: number;
  width: number;
  height: number;
  rendering: boolean;
  pixels: number[][];
  tiles: { id: string; width: number; height: number; ready: boolean }[];
  visibleCoverage: boolean;
  allocatedPixels: number;
  activeWorkers: number;
  startedWorkers: number;
  terminatedWorkers: number;
  clearedCanvas: boolean;
  errors: string[];
  cspViolations: string[];
}

declare global {
  interface Window {
    __corpiE2E: {
      activeWorkers: Set<Worker>;
      startedWorkers: number;
      terminatedWorkers: number;
      canvases: Set<HTMLCanvasElement>;
      errors: string[];
      cspViolations: string[];
      fetchHeld: boolean;
      fetchAborted: boolean;
      renderHeld: boolean;
      releaseWork?: () => void;
      searchScrollAtClick?: number;
    };
    __corpiQuestionProbe?: { replies: number[]; controlledReady: boolean; restore: () => void };
    __historicalCitation?: { copies: { path: string; bytes: number[] }[]; restore: () => void };
  }
}

const results = process.env.CORPI_E2E_RESULTS ?? path.resolve("e2e-results");
const textPdf: PdfFixture = { filename: "native-text.pdf", kind: "text" };
const rasterPdf: PdfFixture = { filename: "native-raster.pdf", kind: "raster" };
const invalidPdf: PdfFixture = { filename: `native-invalid-${"x".repeat(180)}.pdf`, kind: "invalid" };
const nativeViewportChecks = process.platform !== "win32" || process.env.CORPI_E2E_PROVIDER === "embedded";
const draftInput = '.notebook-chat:not([hidden]) textarea';
const evidence: Record<string, unknown> = { fixtures: [], observations: [] };
const firstPageColor = [51, 128, 204];
const secondPageColor = [204, 51, 77];
const rasterColor = [204, 136, 85];
let lastObservation = "startup";

function record(name: string, value: unknown) {
  if (name !== "native-stale-command") lastObservation = name;
  (evidence.observations as unknown[]).push({ name, value });
  mkdirSync(results, { recursive: true });
  writeFileSync(path.join(results, "viewer.json"), `${JSON.stringify(evidence, null, 2)}\n`);
}

async function viewerSnapshot(): Promise<ViewerSnapshot> {
  return browser.execute(() => {
    const viewer = document.querySelector("[data-testid='pdf-viewer']");
    const surface = viewer?.querySelector<HTMLElement>("[data-testid='pdf-tile-surface']");
    const region = surface?.parentElement;
    const width = Number(surface?.dataset.pageWidth ?? 0);
    const height = Number(surface?.dataset.pageHeight ?? 0);
    const observation = window.__corpiE2E;
    const canvases = Array.from(surface?.querySelectorAll<HTMLCanvasElement>("canvas") ?? []);
    const pixels: number[][] = [];
    const tiles = canvases.map((canvas) => {
      observation.canvases.add(canvas);
      const context = canvas.getContext("2d");
      if (context && canvas.width && canvas.height) {
        for (const [x, y] of [[0.1, 0.1], [0.5, 0.1], [0.9, 0.9]]) {
          pixels.push(Array.from(context.getImageData(Math.floor(canvas.width * x), Math.floor(canvas.height * y), 1, 1).data));
        }
      }
      return { id: canvas.dataset.tile ?? "", width: canvas.width, height: canvas.height, ready: canvas.dataset.ready === "true" };
    });
    const expected: string[] = [];
    let positioned = false;
    if (surface && region && width > 0 && height > 0) {
      const bounds = surface.getBoundingClientRect();
      const clip = region.getBoundingClientRect();
      if (bounds.width > 0 && bounds.height > 0) {
        const left = Math.max(0, (clip.left + region.clientLeft - bounds.left) * width / bounds.width);
        const top = Math.max(0, (clip.top + region.clientTop - bounds.top) * height / bounds.height);
        const right = Math.min(width, (clip.left + region.clientLeft + region.clientWidth - bounds.left) * width / bounds.width);
        const bottom = Math.min(height, (clip.top + region.clientTop + region.clientHeight - bounds.top) * height / bounds.height);
        for (let y = Math.floor(top / 512) * 512; y < bottom; y += 512) {
          for (let x = Math.floor(left / 512) * 512; x < right; x += 512) expected.push(`${x}:${y}`);
        }
        positioned = canvases.every((canvas) => {
          const [x, y] = (canvas.dataset.tile ?? "").split(":").map(Number);
          const tile = canvas.getBoundingClientRect();
          return Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0
            && canvas.width === Math.min(512, width - x) && canvas.height === Math.min(512, height - y)
            && Math.abs(tile.left - bounds.left - x * bounds.width / width) < 0.1
            && Math.abs(tile.top - bounds.top - y * bounds.height / height) < 0.1
            && Math.abs(tile.width - canvas.width * bounds.width / width) < 0.1
            && Math.abs(tile.height - canvas.height * bounds.height / height) < 0.1;
        });
      }
    }
    const visibleCoverage = positioned && expected.length > 0 && expected.length === tiles.length
      && new Set(tiles.map((tile) => tile.id)).size === tiles.length
      && expected.every((id) => tiles.some((tile) => tile.id === id && tile.ready));
    return {
      filename: viewer?.querySelector("h2")?.textContent ?? "",
      page: Number(viewer?.querySelector<HTMLInputElement>("[aria-label='Page number']")?.value ?? 0),
      zoom: Number(viewer?.querySelector("[aria-live='polite']")?.textContent?.replace("%", "") ?? 0),
      // Full-page physical geometry retains the original resolution/cap check;
      // the separate tile evidence proves that real visible content is painted.
      width,
      height,
      rendering: viewer?.querySelector(".pdf-viewer__page")?.getAttribute("aria-busy") !== "false",
      pixels,
      tiles,
      visibleCoverage,
      allocatedPixels: tiles.reduce((sum, tile) => sum + tile.width * tile.height, 0),
      activeWorkers: observation.activeWorkers.size,
      startedWorkers: observation.startedWorkers,
      terminatedWorkers: observation.terminatedWorkers,
      clearedCanvas: Array.from(observation.canvases).every((canvas) => canvas.width === 0 && canvas.height === 0),
      errors: Array.from(viewer?.querySelectorAll("[role='alert']") ?? [], (node) => node.textContent ?? ""),
      cspViolations: observation.cspViolations,
    };
  });
}

function matchesPage(snapshot: ViewerSnapshot, color: number[]): boolean {
  return !snapshot.rendering && snapshot.width > 0 && snapshot.height > 0 && snapshot.errors.length === 0
    && snapshot.visibleCoverage && snapshot.tiles.length > 0
    && snapshot.tiles.every((tile) => tile.ready && tile.width > 0 && tile.height > 0 && tile.width <= 512 && tile.height <= 512)
    && snapshot.pixels.length === snapshot.tiles.length * 3
    && snapshot.pixels.every((pixel) => pixel[3] === 255
      && color.every((channel, index) => Math.abs(channel - pixel[index]) <= 3));
}

async function waitForPage(color: number[], page = 1): Promise<ViewerSnapshot> {
  let snapshot: ViewerSnapshot;
  await browser.waitUntil(async () => {
    snapshot = await viewerSnapshot();
    if (snapshot.errors.length) throw new Error(`PDF renderer error: ${snapshot.errors.join("; ")}`);
    return snapshot.page === page && snapshot.activeWorkers === 1 && matchesPage(snapshot, color);
  }, { timeout: 30000, timeoutMsg: `The native webview did not paint the expected content of page ${page}` });
  return snapshot!;
}

async function importPdf(fixture: PdfFixture) {
  await $("#add-pdf").waitForEnabled();
  // The descriptor is small even for the near-limit PDF. All bytes go through the UI upload.
  const size = await browser.execute(`
    const bytes = (${pdfFixtureBytes.toString()})(arguments[0]);
    const input = document.querySelector('[data-testid="pdf-file-input"]');
    if (!input) throw new Error('PDF input is missing');
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], arguments[0].filename, { type: 'application/pdf' }));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return bytes.byteLength;
  `, fixture) as number;
  const bytes = pdfFixtureBytes(fixture);
  await expect(size).toBe(bytes.byteLength);
  (evidence.fixtures as unknown[]).push({ ...fixture, bytes: size, sha256: createHash("sha256").update(bytes).digest("hex") });
  record("uploaded-fixture", { filename: fixture.filename, bytes: size });
  await browser.waitUntil(async () => (await $(".source-list").getText()).includes(fixture.filename), {
    timeout: 60000, timeoutMsg: `${fixture.filename} was not saved as a notebook source`,
  });
}

async function clickFileControl(selector: string) {
  // Expanded details can push another row outside the nested Files scroller.
  // Let scrolling settle before asking WebDriver to perform the actual click.
  await browser.execute((target) => {
    document.querySelector(target)!.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  }, selector);
  await browser.waitUntil(() => browser.execute((target) => {
    const button = document.querySelector<HTMLButtonElement>(target);
    if (!button || button.disabled) return false;
    const rect = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  }, selector), { timeout: 5000, timeoutMsg: `File control is covered or outside the visible list: ${selector}` });
  await $(selector).click();
}

async function openPdf(filename: string) {
  const actions = `button[data-ui="source"][aria-label="File actions for ${filename}"]`;
  if (await $(actions).getAttribute("aria-expanded") !== "true") await clickFileControl(actions);
  await waitForSavedImport(filename);
  const open = ".import-list button[data-pdf-open]";
  await expect($(open)).toHaveText("Open");
  await clickFileControl(open);
  await $("[data-testid='pdf-viewer']").waitForDisplayed();
  await $("[data-testid='pdf-viewer'] h2").waitForDisplayed();
  // WebKitGTK's rendered-text endpoint reports empty text for this clipped
  // heading, even when the retained screenshot visibly shows the filename.
  await browser.waitUntil(async () => (await viewerSnapshot()).filename === filename, {
    timeout: 15000, timeoutMsg: `The visible PDF viewer did not identify ${filename}`,
  });
  await browser.waitUntil(() => browser.execute(() => {
    const viewer = document.querySelector("[data-testid='pdf-viewer']");
    return viewer?.matches(":modal") && viewer.contains(document.activeElement);
  }), { timeout: 5000, timeoutMsg: "Opening the PDF did not move focus into a modal viewer" });
}

async function closePdf(viaCancel = false, returnTo = ".import-list button[data-pdf-open]") {
  if (viaCancel && process.env.CORPI_E2E_PROVIDER === "embedded") {
    // This provider dispatches untrusted KeyboardEvents, which cannot trigger
    // native Escape dismissal. Exercise the browser's actual cancel API instead.
    await browser.execute(() => {
      document.querySelector<HTMLDialogElement>("[data-testid='pdf-viewer']")!.requestClose();
    });
  } else if (viaCancel) await browser.keys("Escape");
  else await $("[data-testid='pdf-viewer']").$("button=Close PDF").click();
  await browser.waitUntil(async () => {
    const snapshot = await viewerSnapshot();
    return !snapshot.filename && snapshot.activeWorkers === 0 && snapshot.clearedCanvas;
  }, { timeout: 15000, timeoutMsg: "Closing the PDF did not release its worker and canvas" });
  record("closed", await viewerSnapshot());
  await browser.waitUntil(() => browser.execute((selector) => document.activeElement?.matches(selector) ?? false, returnTo), {
    timeout: 5000, timeoutMsg: "Closing the viewer did not restore focus to its opener",
  });
}

async function selectedNotebookMatches(title: string): Promise<boolean> {
  return browser.execute((expected) => {
    const select = document.querySelector<HTMLElement>("#notebook-select");
    return Boolean(select?.dataset.notebookId && select.querySelector(".notebook-switcher__text > span")?.textContent === expected);
  }, title);
}

async function createNotebook(title: string) {
  if (!(await $("#new-notebook-title").isDisplayed())) {
    await $("#notebook-select").click();
    await $("#new-notebook-toggle").click();
  }
  await $("#new-notebook-title").setValue(title);
  await $("#create-notebook").click();
}

async function resizeNativeViewport(width: number, height: number) {
  const viewport = () => browser.execute(() => ({
    width: innerWidth, height: innerHeight, displayWidth: screen.width, displayHeight: screen.height,
  }));
  let actual = await viewport();
  if (actual.width === width && actual.height === height) return;
  // macOS can clamp a decorated window to the usable screen area. For a display-sized
  // target, use native fullscreen and still require the exact webview dimensions.
  const fullscreen = process.platform === "darwin" && actual.displayWidth === width && actual.displayHeight === height;
  record("native-viewport-request", { width, height, fullscreen, before: actual });
  let restoringDecorations = false;
  if (fullscreen) {
    await browser.fullscreenWindow();
  } else {
    const frame = await browser.getWindowRect();
    restoringDecorations = process.platform === "darwin"
      && actual.width === actual.displayWidth && actual.height === actual.displayHeight
      && frame.width === actual.width && frame.height === actual.height;
    // Resize by the viewport delta so native decorations do not count toward the target.
    await browser.setWindowRect(null, null, frame.width + width - actual.width, frame.height + height - actual.height);
  }
  try {
    await browser.waitUntil(async () => {
      actual = await viewport();
      if (actual.width === width && actual.height === height) return true;
      if (restoringDecorations && actual.width === width && actual.height > 0 && actual.height < height) {
        const frame = await browser.getWindowRect();
        if (frame.width === width && frame.height === height) {
          // The first Set Window Rect left fullscreen and applied the target as
          // an outer size. Add the restored title bar once, within the same wait.
          restoringDecorations = false;
          const correctedHeight = frame.height + height - actual.height;
          record("native-viewport-decoration-correction", { width, height, actual, correctedHeight });
          await browser.setWindowRect(null, null, frame.width, correctedHeight);
        }
      }
      return false;
    }, { timeout: 5000 });
  } catch (cause) {
    throw new Error(
      `Expected a ${width} × ${height} webview, measured ${actual.width} × ${actual.height} on a ${actual.displayWidth} × ${actual.displayHeight} display`,
      { cause },
    );
  }
}

async function passagePage(page: number, zoom: number) {
  const viewer = $("[data-testid='pdf-viewer']");
  await viewer.waitForDisplayed();
  await browser.waitUntil(() => browser.execute((expectedPage, expectedZoom) => {
    const surface = document.querySelector<HTMLElement>(".pdf-reader [data-testid='pdf-tile-surface']");
    return Number(surface?.dataset.pageNumber) === expectedPage && Number(surface?.dataset.zoom) === expectedZoom
      && surface?.parentElement?.getAttribute("aria-busy") === "false"
      && Boolean(surface.querySelector("canvas[data-ready='true']"));
  }, page, zoom), { timeout: 15000, timeoutMsg: `The native reader did not finish painting page ${page} at ${zoom}` });
  return browser.execute(() => {
    const surface = document.querySelector<HTMLElement>(".pdf-reader [data-testid='pdf-tile-surface']")!;
    const page = surface.getBoundingClientRect();
    const clip = surface.parentElement!.getBoundingClientRect();
    const marks = [...surface.querySelectorAll<HTMLElement>(".pdf-reader__highlight")].map(mark => {
      const box = mark.getBoundingClientRect();
      const style = getComputedStyle(mark);
      let darkPixels = 0;
      for (const canvas of surface.querySelectorAll<HTMLCanvasElement>("canvas[data-ready='true']")) {
        const tile = canvas.getBoundingClientRect();
        const left = Math.max(box.left, tile.left);
        const top = Math.max(box.top, tile.top);
        const right = Math.min(box.right, tile.right);
        const bottom = Math.min(box.bottom, tile.bottom);
        if (left >= right || top >= bottom) continue;
        const x = Math.floor((left - tile.left) * canvas.width / tile.width);
        const y = Math.floor((top - tile.top) * canvas.height / tile.height);
        const xEnd = Math.floor((right - tile.left) * canvas.width / tile.width);
        const yEnd = Math.floor((bottom - tile.top) * canvas.height / tile.height);
        if (xEnd <= x || yEnd <= y) continue;
        const pixels = canvas.getContext("2d")!.getImageData(x, y, xEnd - x, yEnd - y).data;
        for (let index = 0; index < pixels.length; index += 4) {
          if (pixels[index] < 96 && pixels[index + 1] < 96 && pixels[index + 2] < 96) darkPixels++;
        }
      }
      return {
        x: (box.left - page.left) / page.width, y: (box.top - page.top) / page.height,
        width: box.width / page.width, height: box.height / page.height, darkPixels,
        visible: box.left >= clip.left && box.right <= clip.right && box.top >= clip.top && box.bottom <= clip.bottom,
        pointerEvents: style.pointerEvents, background: style.backgroundColor,
      };
    });
    const quote = document.querySelector<HTMLElement>(".pdf-reader__quotes");
    const controls = [...document.querySelectorAll<HTMLElement>(".pdf-reader .pdf-chrome__header input, .pdf-reader .pdf-chrome__header button")];
    return {
      filename: surface.closest("[data-testid='pdf-viewer']")?.querySelector("h2")?.textContent ?? "",
      viewport: [innerWidth, innerHeight],
      pageWidth: page.width, pageHeight: page.height, marks,
      quote: quote?.querySelector("blockquote")?.textContent ?? null,
      quoteHeight: quote?.getBoundingClientRect().height ?? 0,
      controlsReachable: controls.every(control => {
        const bounds = control.getBoundingClientRect();
        return control.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
      }),
    };
  });
}

async function openWorkspaceView(name: "Chat" | "Library" | "Settings") {
  const button = $("#workspace-navigation").$(`button=${name}`);
  await button.click();
  await expect(button).toHaveAttribute("aria-current", "page");
}

async function expectVisibleChatTitle(title: string) {
  // WebKitGTK can return empty Get Element Text for this visibly rendered,
  // ellipsis-styled heading. Check its exact text and geometry separately.
  await browser.waitUntil(() => browser.execute((expected) => {
    const subject = document.querySelector<HTMLElement>(".notebook-chat:not([hidden]) .notebook-chat__subject > span");
    if (!subject || subject.innerText !== expected) return false;
    const { left, top, right, bottom, width, height } = subject.getBoundingClientRect();
    const { visibility, opacity } = getComputedStyle(subject);
    return visibility === "visible" && Number(opacity) > 0 && width > 0 && height > 0
      && left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight;
  }, title), { timeout: 15000, timeoutMsg: `Chat did not display the exact title "${title}" in the viewport` });
}

async function importFromChat(fixture: PdfFixture) {
  await $('.notebook-chat [aria-label="Attach PDFs"]').click();
  // Exercise the composer import action and provide the selected file to its
  // real input. The native file dialog and system clipboard are not involved.
  await browser.execute(`
    const input = document.querySelector('[data-testid="pdf-file-input"]');
    if (!input) throw new Error('PDF input is missing');
    const bytes = (${pdfFixtureBytes.toString()})(arguments[0]);
    input.click = () => {
      delete input.click;
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], arguments[0].filename, { type: 'application/pdf' }));
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    };
  `, fixture);
  await $('.notebook-chat [aria-label="Notebook PDFs"]').$("button=Import PDF…").click();
  await expect($(".chat-composer__files")).toHaveText(expect.stringContaining(fixture.filename), { wait: 30000 });
}

async function checkChatViewport(width: number, height: number) {
  const layout = await browser.execute(() => {
    const chat = document.querySelector<HTMLElement>(".notebook-chat:not([hidden])")!;
    const controls = Array.from(document.querySelectorAll<HTMLElement>("#workspace-navigation button"));
    controls.push(...chat.querySelectorAll<HTMLElement>('[aria-label="Attach PDFs"], textarea'));
    return {
      width: innerWidth, height: innerHeight,
      noHorizontalOverflow: document.documentElement.scrollWidth <= innerWidth && chat.scrollWidth <= chat.clientWidth,
      controlsReachable: controls.every(control => {
        const rect = control.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0
          && control.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      }),
    };
  });
  record("native-chat-viewport", layout);
  await expect(layout).toEqual({ width, height, noHorizontalOverflow: true, controlsReachable: true });
}

async function verifyStaleQuestionSelection(notebookId: string, filename: string, draft: string) {
  await browser.execute((book, name) => {
    const realFetch = window.fetch;
    const probe = { replies: [] as number[], controlledReady: false, restore: () => { window.fetch = realFetch; } };
    window.__corpiQuestionProbe = probe;
    window.fetch = async (input, init) => {
      const response = await realFetch(input, init);
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href);
      const notebook = `/notebooks/${encodeURIComponent(book)}`;
      if (url.hostname !== "127.0.0.1") return response;
      if (url.pathname.startsWith(`${notebook}/conversations/`) && url.pathname.endsWith("/questions") && init?.method === "POST") {
        probe.replies.push(response.status);
      }
      if (url.pathname !== `${notebook}/questions/ready-pdfs` || !response.ok) return response;
      if ((await response.clone().json() as unknown[]).length) {
        throw new Error("The stale selection check requires a disposable notebook with no search-ready PDFs");
      }
      // Simulate a stale ready list. The real submission must reject the
      // unindexed source before any retrieval or provider call.
      const sources = await realFetch(new URL(`${notebook}/sources`, url), { headers: init?.headers }).then(r => r.json());
      const source = (sources as Array<{ id: string; current_import_filename: string }>).find(s => s.current_import_filename === name);
      if (!source) throw new Error("Native Chat fixture was not saved by the core");
      const imports = await realFetch(new URL(`/sources/${encodeURIComponent(source.id)}/imports`, url), { headers: init?.headers }).then(r => r.json());
      const current = (imports as Array<{ is_current: boolean; source_version_id: string }>).find(pdf => pdf.is_current);
      if (!current?.source_version_id) throw new Error("Native Chat fixture has no saved PDF version");
      probe.controlledReady = true;
      return Response.json([{ source_id: source.id, source_version_id: current.source_version_id }]);
    };
  }, notebookId, filename);
  try {
    await $('.notebook-chat [aria-label="Refresh Chat"]').click();
    await $('.notebook-chat [aria-label="Send"]').waitForEnabled();
    await $('.notebook-chat [aria-label="Send"]').click();
    await expect($(".chat-status--notice")).toHaveText(/No PDFs are ready for questions yet/);
    await expect($(draftInput)).toHaveValue(draft);
    const observation = await browser.execute(() => ({
      controlledReady: window.__corpiQuestionProbe!.controlledReady,
      replies: window.__corpiQuestionProbe!.replies,
    }));
    await expect(observation).toEqual({ controlledReady: true, replies: [409] });
    record("native-chat-stale-selection", observation);
    await browser.saveScreenshot(path.join(results, "chat-1024x768-stale-selection.png"));
  } finally {
    await browser.execute(() => window.__corpiQuestionProbe?.restore());
  }
}

describe("Corpi native notebook and PDF workflow", () => {
  it("launches the real shell and core in the native webview", async () => {
    if (process.platform === "win32" && process.env.CORPI_E2E_VERIFY_PROFILE === "1") {
      const isolated = execFileSync("powershell.exe", ["-NoProfile", "-Command",
        "$expected = $env:WEBVIEW2_USER_DATA_FOLDER; if (!$expected -or !(Test-Path -LiteralPath $expected)) { exit 1 }; "
        + "$owned = Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe'\" | "
        + "Where-Object { $_.CommandLine -and $_.CommandLine.Contains($expected) -and $_.CommandLine.Contains('--user-data-dir=') }; "
        + "if (!$owned) { exit 1 }; 'isolated'"], { encoding: "utf8", timeout: 15000 }).trim();
      await expect(isolated).toBe("isolated");
      record("native-webview-profile", { isolated: true });
    }
    // WDIO may refetch a stale handle successfully while WKWebView also reports
    // its page-side exception globally. Retain the offending protocol operation;
    // never clear/filter the global errors or relax the later empty-error check.
    browser.on("result", ({ command, result }) => {
      if (isStaleElementResult(result)) {
        record("native-stale-command", { command, afterObservation: lastObservation });
      }
    });
    if (process.platform === "win32" && process.env.CORPI_E2E_PROVIDER !== "embedded") {
      const bidiSession = typeof browser.capabilities.webSocketUrl === "string";
      record("native-session-protocol", { webdriverClassic: !bidiSession });
      await expect(bidiSession).toBe(false);
    }
    try {
      await browser.waitUntil(async () => {
        for (const handle of await browser.getWindowHandles()) {
          await browser.switchToWindow(handle);
          if (await $("#core-status").isExisting()) return true;
        }
        return false;
      }, { timeout: 30000, timeoutMsg: "No app webview displayed the core status" });
    } catch (cause) {
      const page = await browser.execute(() => ({
        href: location.href,
        title: document.title,
        readyState: document.readyState,
        root: document.querySelector("#root")?.innerHTML ?? null,
        body: document.body?.innerText ?? null,
        resources: performance.getEntriesByType("resource").map((entry) => entry.name),
      }));
      record("startup-failure", page);
      record("startup-window-handles", await browser.getWindowHandles());
      throw new Error(`Native app startup failed: ${JSON.stringify(page)}`, { cause });
    }
    await expect($("#core-status")).toHaveText(/Core ready/);
    const platform = await browser.execute(() => {
      const observation: Window["__corpiE2E"] = {
        activeWorkers: new Set(), startedWorkers: 0, terminatedWorkers: 0,
        canvases: new Set(), errors: [], cspViolations: [],
        fetchHeld: false, fetchAborted: false, renderHeld: false,
      };
      window.__corpiE2E = observation;
      // Track even tiles that are evicted between snapshots. Removing a node
      // without zeroing its backing must fail the existing close/release story.
      new MutationObserver((records) => {
        for (const record of records) for (const node of record.addedNodes) {
          if (node instanceof HTMLCanvasElement && node.dataset.tile) observation.canvases.add(node);
        }
      }).observe(document.body, { childList: true, subtree: true });
      const NativeWorker = window.Worker;
      window.Worker = class extends NativeWorker {
        constructor(url: string | URL, options?: WorkerOptions) {
          super(url, options);
          observation.activeWorkers.add(this);
          observation.startedWorkers += 1;
          this.addEventListener("error", () => observation.errors.push("Native worker error"));
        }
        terminate() {
          if (observation.activeWorkers.delete(this)) observation.terminatedWorkers += 1;
          super.terminate();
        }
      };
      document.addEventListener("securitypolicyviolation", (event) => {
        observation.cspViolations.push(event.violatedDirective);
      });
      window.addEventListener("error", (event) => observation.errors.push(event.message));
      window.addEventListener("unhandledrejection", () => observation.errors.push("Unhandled rejection"));
      return { userAgent: navigator.userAgent, origin: location.origin, devicePixelRatio: devicePixelRatio };
    });
    record("native-platform", { ...platform, capabilities: browser.capabilities });
    record("app-webview", { selected: await browser.getWindowHandle(), handles: await browser.getWindowHandles() });
    const notebookTitle = `Native viewer ${randomUUID()}`;
    // An older selection also satisfies /.+/. Prove that it is not mistaken
    // for the newly requested notebook, then wait for the exact new selection.
    const previousMatched = await selectedNotebookMatches(notebookTitle);
    await expect(previousMatched).toBe(false);
    await createNotebook(notebookTitle);
    await browser.waitUntil(() => selectedNotebookMatches(notebookTitle), {
      timeout: 10000, timeoutMsg: "The newly created viewer notebook was not selected",
    });
    await expect($("#notebook-select")).toHaveAttribute("data-notebook-id", /.+/);
    await expect($("#workspace-navigation").$("button=Chat")).toHaveAttribute("aria-current", "page");
    await expect($(".notebook-chat__messages")).toHaveText("Create a conversation to ask about your notebook.");
    record("created-notebook-selection", {
      previousMatched, matchedRequested: await selectedNotebookMatches(notebookTitle),
    });
  });

  it("paints distinct PDF pages, navigates, zooms, and releases the native worker", async () => {
    await openWorkspaceView("Library");
    await importPdf(textPdf);
    await openPdf(textPdf.filename);
    const first = await waitForPage(firstPageColor);
    const inertBackground = await browser.execute(() => {
      document.querySelector<HTMLButtonElement>("#notebook-select")!.focus();
      return document.querySelector("[data-testid='pdf-viewer']")!.contains(document.activeElement);
    });
    await expect(inertBackground).toBe(true);
    const nativeKeys = process.env.CORPI_E2E_PROVIDER !== "embedded";
    if (nativeKeys) {
      // Establish a known starting control after the inert-background probe.
      // The keyboard sequence must not depend on that probe's resulting focus.
      await browser.execute(() => {
        document.querySelector<HTMLButtonElement>(".pdf-reader .pdf-chrome__title button")!.focus();
      });
      for (const name of ["Page number", "Go", "Next page", "Zoom out", "Zoom in", "Close PDF", "Page number"]) {
        await browser.keys("Tab");
        // Native input dispatch can return before WebKit's focus transition.
        // Still require the exact next control, not merely any modal descendant.
        await browser.waitUntil(() => browser.execute((expected) =>
          document.querySelector("[data-testid='pdf-viewer']")!.contains(document.activeElement)
            && (document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent?.trim()) === expected,
        name), { timeout: 5000, timeoutMsg: `Native Tab did not focus ${name} in visual order` });
      }
    }
    record("modal-keyboard-focus", {
      backgroundFocusBlocked: inertBackground, trustedTabSteps: nativeKeys ? 7 : 0,
      keyboardCoverage: nativeKeys ? "native key input" : "embedded keys are synthetic; modal focus/inert/cancel API checked",
    });
    await expect(first.activeWorkers).toBe(1);
    await expect(matchesPage(first, secondPageColor)).toBe(false); // stale page control
    await expect(matchesPage({ ...first, visibleCoverage: false }, firstPageColor)).toBe(false);
    await expect(matchesPage({ ...first, tiles: first.tiles.map((tile) => ({ ...tile, ready: false })) }, firstPageColor)).toBe(false);
    const blank = await browser.execute(() => {
      const canvas = document.createElement("canvas");
      const pixel = Array.from(canvas.getContext("2d")!.getImageData(0, 0, 1, 1).data);
      return [pixel, pixel, pixel];
    });
    await expect(matchesPage({ ...first, pixels: blank }, firstPageColor)).toBe(false); // allocated canvas control
    record("first-page", first);
    await browser.saveScreenshot(path.join(results, "text-page-one.png"));
    await $("[data-testid='pdf-viewer'] [aria-label='Next page']").click();
    record("second-page", await waitForPage(secondPageColor, 2));
    await browser.saveScreenshot(path.join(results, "text-page-two.png"));
    await $("[data-testid='pdf-viewer'] [aria-label='Previous page']").click();
    await waitForPage(firstPageColor);
    await $("[data-testid='pdf-viewer'] [aria-label='Zoom in']").waitForEnabled();
    await $("[data-testid='pdf-viewer'] [aria-label='Zoom in']").click();
    await expect($("[data-testid='pdf-viewer'] [aria-live='polite']")).toHaveText("110%");
    await waitForPage(firstPageColor);
    await browser.waitUntil(() => browser.execute(() => {
      const image = document.querySelector<HTMLImageElement>(".reading-shelf img");
      return image && image.naturalWidth > 0 && image.naturalWidth <= 96 && image.naturalHeight <= 144;
    }), { timeout: 10000, timeoutMsg: "The painted page did not produce a reading card thumbnail" });
    await closePdf();
    await $(".file-line [aria-pressed]").click();
    await browser.waitUntil(() => browser.execute(() => {
      const card = document.querySelector(".reading-shelf button");
      const preview = document.querySelector(".pdf-inline");
      return !!card && !!preview && !!preview.querySelector("canvas[data-ready=true]")
        && Math.abs(card.getBoundingClientRect().top - preview.getBoundingClientRect().top) < 1;
    }), { timeout: 15000, timeoutMsg: "The preview did not paint alongside the reading card" });
    await browser.saveScreenshot(path.join(results, "library-preview.png"));
    if (process.env.CORPI_E2E_PROVIDER === "embedded") {
      // The embedded driver calls el.click() then el.focus(), overriding the
      // app's focus return just before React removes the close button.
      await browser.execute(() => {
        const close = document.querySelector<HTMLButtonElement>("[aria-label='Close preview']")!;
        close.focus();
        if (document.activeElement !== close) throw new Error("Preview close could not receive focus");
        close.click();
      });
    } else await $("[aria-label='Close preview']").click();
    await browser.waitUntil(() => browser.execute(() => window.__corpiE2E.activeWorkers.size === 0),
      { timeout: 10000, timeoutMsg: "Closing preview did not release its worker" });
    const focus = await browser.execute(() => ({
      name: document.activeElement?.getAttribute("aria-label"), element: document.activeElement?.tagName,
      onEye: document.activeElement === document.querySelector(".file-line [aria-pressed='false']"),
    }));
    record("preview-close-focus", focus);
    await expect(focus).toEqual({ name: `Preview ${textPdf.filename}`, element: "BUTTON", onEye: true });
    await $(".reading-shelf button").click();
    await expect((await waitForPage(firstPageColor)).filename).toBe(textPdf.filename);
    await closePdf(true, ".reading-shelf button");
  });

  it("renders a near-25-MB raster PDF under the 20-MP cap and switches saved files", async () => {
    await importPdf(rasterPdf);
    await openPdf(rasterPdf.filename);
    await waitForPage(rasterColor);
    for (let step = 0; step < 17; step += 1) {
      const before = (await viewerSnapshot()).zoom;
      await $("[data-testid='pdf-viewer'] [aria-label='Zoom in']").waitForEnabled();
      await $("[data-testid='pdf-viewer'] [aria-label='Zoom in']").click();
      await browser.waitUntil(async () => (await viewerSnapshot()).zoom > before,
        { timeout: 5000, timeoutMsg: "PDF viewer zoom did not advance" });
    }
    let snapshot: ViewerSnapshot;
    await browser.waitUntil(async () => {
      snapshot = await viewerSnapshot();
      const pixels = snapshot.width * snapshot.height;
      return snapshot.zoom >= 260 && pixels >= 19_000_000 && pixels <= 20_000_000
        && matchesPage(snapshot, rasterColor);
    }, { timeout: 30000, timeoutMsg: "The raster PDF did not finish painting a bounded near-20-MP canvas" });
    record("near-limit-raster", snapshot!);
    await expect(snapshot!.allocatedPixels).toBeLessThan(snapshot!.width * snapshot!.height);
    await browser.saveScreenshot(path.join(results, "near-limit-raster.png"));
    // Content must survive tile replacement at every scroll edge, not merely
    // paint a small top-left surface that reports the desired full-page size.
    for (const [left, top] of [[1, 0], [1, 1], [0, 1], [0, 0]]) {
      await browser.execute((left, top) => {
        const region = document.querySelector<HTMLElement>(".pdf-viewer__page")!;
        region.scrollLeft = (region.scrollWidth - region.clientWidth) * left;
        region.scrollTop = (region.scrollHeight - region.clientHeight) * top;
      }, left, top);
      record("near-limit-scroll", { left, top, snapshot: await waitForPage(rasterColor) });
    }
    // Close and switch through the normal modal UI, then reopen the previous saved file.
    await closePdf();
    await openPdf(textPdf.filename);
    const switched = await waitForPage(firstPageColor);
    await expect(switched.activeWorkers).toBe(1);
    record("switched-to-text", switched);
    await closePdf();
    await openPdf(rasterPdf.filename);
    await waitForPage(rasterColor);
    await closePdf();
  });

  it("closes during a real fetch and render, releases work, and reopens first try", async () => {
    await browser.execute(() => {
      const observation = window.__corpiE2E;
      const nativeFetch = window.fetch;
      let release: (() => void) | undefined;
      observation.fetchHeld = false;
      observation.fetchAborted = false;
      window.fetch = async (input, init) => {
        const response = await nativeFetch(input, init);
        if (String(input).endsWith("/pdf")) {
          await new Promise<void>((resolve, reject) => {
            const abort = () => {
              observation.fetchAborted = true;
              reject(new DOMException("Viewer closed", "AbortError"));
            };
            release = () => { init?.signal?.removeEventListener("abort", abort); resolve(); };
            init?.signal?.addEventListener("abort", abort, { once: true });
            observation.fetchHeld = true;
            if (init?.signal?.aborted) abort();
          });
        }
        return response;
      };
      observation.releaseWork = () => { window.fetch = nativeFetch; release?.(); };
    });
    await openPdf(rasterPdf.filename);
    await browser.waitUntil(() => browser.execute(() => window.__corpiE2E.fetchHeld),
      { timeout: 15000, timeoutMsg: "The real PDF response never reached the controlled fetch boundary" });
    await expect($("[data-testid='pdf-viewer'] [role='status']")).toBeDisplayed();
    record("close-during-fetch", await viewerSnapshot());
    await closePdf();
    await expect(await browser.execute(() => window.__corpiE2E.fetchAborted)).toBe(true);
    await browser.execute(() => window.__corpiE2E.releaseWork?.());

    await openPdf(rasterPdf.filename);
    await waitForPage(rasterColor);
    await browser.execute(() => {
      const observation = window.__corpiE2E;
      const nativeFrame = window.requestAnimationFrame;
      const pending: Array<() => void> = [];
      observation.renderHeld = false;
      window.requestAnimationFrame = (callback) => nativeFrame((timestamp) => {
        if (document.querySelector(".pdf-viewer__page")?.getAttribute("aria-busy") === "true") {
          pending.push(() => callback(timestamp));
          observation.renderHeld = true;
        } else callback(timestamp);
      });
      observation.releaseWork = () => {
        window.requestAnimationFrame = nativeFrame;
        for (const callback of pending) callback();
      };
    });
    await $("[data-testid='pdf-viewer'] [aria-label='Zoom in']").click();
    await browser.waitUntil(async () => {
      const held = await browser.execute(() => window.__corpiE2E.renderHeld);
      const snapshot = await viewerSnapshot();
      return held && snapshot.rendering && snapshot.width > 0 && snapshot.activeWorkers === 1;
    }, { timeout: 15000, timeoutMsg: "The real renderer never reached the controlled animation-frame boundary" });
    record("close-during-render", await viewerSnapshot());
    await closePdf();
    await browser.execute(() => window.__corpiE2E.releaseWork?.());
    await openPdf(rasterPdf.filename);
    record("reopened-after-cancel", await waitForPage(rasterColor));
    await closePdf(true);
    await expect(await browser.execute(() => window.__corpiE2E.errors)).toEqual([]);
  });

  it("shows a readable load failure while retaining the saved original", async () => {
    await importPdf(invalidPdf);
    await openPdf(invalidPdf.filename);
    await $("[data-testid='pdf-viewer'] [role='alert']").waitForDisplayed({ timeout: 30000 });
    await expect($("[data-testid='pdf-viewer'] [role='alert']")).toHaveText(/Couldn't open/);
    const layout = await browser.execute(() => {
      const viewer = document.querySelector("[data-testid='pdf-viewer']")!;
      const message = viewer.querySelector<HTMLElement>(".pdf-viewer__message")!;
      const page = viewer.querySelector<HTMLElement>(".pdf-viewer__page")!;
      const rect = message.getBoundingClientRect();
      return {
        pageHidden: page.hidden && page.getClientRects().length === 0,
        wraps: getComputedStyle(message).overflowWrap === "anywhere",
        boundedWidth: rect.width <= viewer.getBoundingClientRect().width,
        noHorizontalOverflow: message.scrollWidth <= message.clientWidth,
      };
    });
    await expect(layout).toEqual({ pageHidden: true, wraps: true, boundedWidth: true, noHorizontalOverflow: true });
    record("fatal-load-layout", layout);
    record("invalid-pdf-error", await viewerSnapshot());
    await browser.saveScreenshot(path.join(results, "invalid-pdf-error.png"));
    await closePdf();
    await expect($(".import-list")).toHaveText(expect.stringContaining(invalidPdf.filename));
    const security = await browser.execute(() => ({
      cspViolations: window.__corpiE2E.cspViolations,
      workerErrors: window.__corpiE2E.errors,
    }));
    await expect(security.cspViolations).toEqual([]);
    await expect(security.workerErrors).toEqual([]);
    record("worker-and-csp", security);
  });
  if (process.env.CORPI_RUN_MODEL_DOWNLOAD === "1" || process.env.CORPI_RUN_INSTALLED_MODEL_E2E === "1") it(
    "prepares the default model, publishes PDF readiness, and switches the notebook model",
    async () => {
      const previousNotebook = await $("#notebook-select").getAttribute("data-notebook-id");
      await createNotebook(`Native search ${randomUUID()}`);
      await browser.waitUntil(async () => (await $("#notebook-select").getAttribute("data-notebook-id")) !== previousNotebook, {
        timeout: 10000, timeoutMsg: "The new search notebook was not selected",
      });
      await openWorkspaceView("Library");
      await browser.waitUntil(() => browser.execute(() => document.querySelectorAll(".source-list li").length === 0), {
        timeout: 10000, timeoutMsg: "Previous notebook sources did not clear",
      });
      await $("#search-settings-toggle").click();
      await $("#search-model").waitForDisplayed();
      // Closing Search options unmounts its controls. Resolve the current panel
      // after reopening, including during an active model rebuild.
      const settings = () => $("[aria-label='Local search models']");
      const installed = (name: string) => browser.execute((expected) => {
        const rows = document.querySelectorAll("[aria-label='Supported search models'] li");
        return Array.from(rows).some((row) => row.querySelector("strong")?.textContent === expected
          && row.querySelector("[role='status']")?.textContent === "installed");
      }, name);
      await expect($("#search-model")).toHaveValue("bekko-a8m-quint8-avx2");
      const defaultName = "English, French and Arabic search";
      if (!(await installed(defaultName))) {
        if (process.env.CORPI_RUN_MODEL_DOWNLOAD !== "1") {
          throw new Error("Installed-model native verification requires cached Bekko; downloads are disabled");
        }
        await settings().$(`[aria-label="Download ${defaultName}"]`).click();
        record("native-model-download-started", { profile: "bekko-a8m-quint8-avx2" });
        await browser.waitUntil(() => installed(defaultName), {
          timeout: 620000, timeoutMsg: "Default Bekko model setup did not complete",
        });
      }
      await $("#search-settings-toggle").click();
      const fixture: PdfFixture = { filename: "native-search.pdf", kind: "search-text" };
      const started = Date.now();
      await importPdf(fixture);
      await openPdf(fixture.filename);
      await waitForPage(firstPageColor);
      await closePdf();
      const readyPdf = () => $(".import-list li[data-processing-state='ready'][data-current='true']");
      await readyPdf().waitForDisplayed({
        timeout: 90000, timeoutMsg: "Readable native PDF did not publish readiness",
      });
      await expect($("[aria-label='Search preparation']")).toHaveText(expect.stringContaining("Search data ready"));
      record("native-search-ready", { importToUiReadyMs: Date.now() - started, fixture: fixture.filename });
      await browser.saveScreenshot(path.join(results, "search-ready.png"));

      const searchInput = $("#notebook-search-query");
      const query = "soil moisture";
      const citation = '[aria-label="Open native-search.pdf, page 2"]';
      for (const mode of ["words", "meaning"]) {
        await $("#search-settings-toggle").click();
        await $(`#notebook-search-mode-${mode}`).click();
        await $("#search-settings-toggle").click();
        if (mode === "words") await searchInput.setValue(query);
        await $(citation).waitForDisplayed({ timeout: mode === "meaning" ? 90000 : 30000 });
        const scrollBeforeClick = await browser.execute((selector) => {
          const search = document.querySelector("#notebook-search-passages")!;
          const observation = window.__corpiE2E;
          observation.searchScrollAtClick = undefined;
          // WebDriver can scroll before dispatching the click. Capture the position
          // at activation, before Corpi moves focus or opens the reader.
          search.querySelector(selector)!.addEventListener("click", () => {
            observation.searchScrollAtClick = search.scrollTop;
          }, { capture: true, once: true });
          return search.scrollTop;
        }, citation);
        await $(citation).click();
        await expect((await waitForPage(secondPageColor, 2)).filename).toBe(fixture.filename);
        await closePdf(true, citation);
        await expect(searchInput).toHaveValue(query);
        await expect($(".notebook-search")).toHaveAttribute("data-mode", mode);
        await expect($(citation)).toBeDisplayed();
        const scroll = await browser.execute(() => ({
          atClick: window.__corpiE2E.searchScrollAtClick ?? null,
          afterClose: document.querySelector("#notebook-search-passages")!.scrollTop,
        }));
        record("native-search-reader", { mode, page: 2, scrollBeforeClick, scroll });
        await expect(scroll.atClick).not.toBeNull();
        await expect(scroll.afterClose).toBe(scroll.atClick);
      }
      await $("button=Browse files").click();
      if (!(await $("#search-model").isDisplayed())) await $("#search-settings-toggle").click();

      if (process.env.CORPI_E2E_PROVIDER === "embedded") {
        // The embedded provider's option click does not dispatch a native
        // select change. Exercise the UI handler with an explicit DOM event.
        await browser.execute(() => {
          const select = document.querySelector<HTMLSelectElement>("#search-model")!;
          select.value = "multilingual-e5";
          select.dispatchEvent(new Event("change", { bubbles: true }));
        });
      } else {
        await $("#search-model").selectByAttribute("value", "multilingual-e5");
      }
      await browser.waitUntil(async () => (await settings().getText()).includes("Current search stays usable"), {
        timeout: 10000, timeoutMsg: "Pending model choice did not explain preserved search",
      });
      await expect(readyPdf()).toBeDisplayed();
      await $("#search-settings-toggle").click();
      await $("#search-model").waitForExist({ reverse: true });
      await $("#search-settings-toggle").click();
      await expect($("#search-model")).toHaveValue("multilingual-e5");
      if (!(await installed("Multilingual search"))) {
        if (process.env.CORPI_RUN_MODEL_DOWNLOAD !== "1") {
          throw new Error("Installed-model native verification requires cached E5; downloads are disabled");
        }
        await settings().$('[aria-label="Download Multilingual search"]').click();
        record("native-model-download-started", { profile: "multilingual-e5" });
      }
      await browser.waitUntil(async () => (await settings().getAttribute("data-active-profile")) === "multilingual-e5", {
        timeout: 700000, timeoutMsg: "Multilingual download and notebook rebuild did not activate",
      });
      await expect(readyPdf()).toBeDisplayed();
      record("native-model-switch", { active: "multilingual-e5", originalRetained: true });
      await browser.saveScreenshot(path.join(results, "model-switch-ready.png"));
      await $("#search-settings-toggle").click();
      await openPdf(fixture.filename);
      await waitForPage(firstPageColor);
      await closePdf();
    },
  );

  if (process.env.CORPI_RUN_PASSAGE_READER_E2E === "1" && nativeViewportChecks) it(
    "reads exact Words and Meaning passages and an uncertain saved quote in both native viewports",
    async function (this: { timeout: (milliseconds: number) => void }) {
      this.timeout(8 * 60_000);
      const title = `Native saved passages ${randomUUID()}`;
      await createNotebook(title);
      await browser.waitUntil(() => selectedNotebookMatches(title));
      await openWorkspaceView("Library");
      await $("#search-settings-toggle").click();
      await $("#search-model").waitForDisplayed();
      await browser.execute(() => {
        const model = document.querySelector<HTMLSelectElement>("#search-model")!;
        model.value = "multilingual-e5";
        model.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await expect($("[aria-label='Local search models']")).toHaveAttribute("data-active-profile", "multilingual-e5");
      await $("#search-settings-toggle").click();
      const fixture: PdfFixture = { filename: "native-saved-passages.pdf", kind: "saved-passages" };
      await importPdf(fixture);
      await openPdf(fixture.filename);
      await passagePage(1, 1);
      await closePdf();
      await $(".import-list li[data-processing-state='ready'][data-current='true']").waitForDisplayed({
        timeout: 240000, timeoutMsg: "The offline PDF did not finish search preparation",
      });
      const searchInput = $("#notebook-search-query");
      const anchor = `[aria-label="Open ${fixture.filename}, page 2"]`;
      const uncertain = `[aria-label="Open ${fixture.filename}, page 3"]`;
      for (const [width, height] of [[680, 600], [1024, 768]]) {
        await resizeNativeViewport(width, height);
        for (const mode of ["words", "meaning"]) {
          await $("#search-settings-toggle").click();
          await $(`#notebook-search-mode-${mode}`).click();
          await $("#search-settings-toggle").click();
          const query = "tidewater beacon periscope";
          await searchInput.setValue(query);
          await $(anchor).waitForDisplayed({ timeout: 90000 });
          await browser.execute((selector) => {
            const list = document.querySelector("#notebook-search-passages")!;
            list.querySelector(selector)!.addEventListener("click", () => {
              window.__corpiE2E.searchScrollAtClick = list.scrollTop;
            }, { capture: true, once: true });
          }, anchor);
          await $(anchor).click();
          const original = await passagePage(2, 1);
          record("native-saved-passage", { mode, ...original });
          await expect(original.filename).toBe(fixture.filename);
          await expect(original.viewport).toEqual([width, height]);
          await expect([original.pageWidth, original.pageHeight]).toEqual([600, 500]);
          await expect(original.controlsReachable).toBe(true);
          await expect(original.quote).toBeNull();
          await expect(original.marks).toHaveLength(2);
          for (const [index, mark] of original.marks.entries()) {
            await expect(Math.abs(mark.x * 600 - 61)).toBeLessThan(2);
            await expect(Math.abs(mark.y * 500 - [98, 268][index])).toBeLessThan(5);
            await expect(Math.abs(mark.width * 600 - [315, 301][index])).toBeLessThan(2);
            await expect(Math.abs(mark.height * 500 - 36)).toBeLessThan(2);
            await expect(mark.darkPixels).toBeGreaterThan(250);
            await expect(mark.visible).toBe(true);
            await expect(mark.pointerEvents).toBe("none");
            await expect(mark.background).toBe("rgba(232, 174, 65, 0.32)");
          }
          await browser.saveScreenshot(path.join(results, `saved-passage-${mode}-${width}x${height}.png`));
          await $(".pdf-reader [aria-label='Zoom in']").click();
          const zoomed = await passagePage(2, 1.1);
          record("native-saved-passage-zoom", { mode, ...zoomed });
          await expect(zoomed.pageWidth).toBe(660);
          await expect(zoomed.marks).toHaveLength(2);
          for (const [index, mark] of zoomed.marks.entries()) {
            await expect(Math.abs(mark.x - original.marks[index].x)).toBeLessThan(0.001);
            await expect(Math.abs(mark.y - original.marks[index].y)).toBeLessThan(0.001);
          }
          await $(".pdf-reader [aria-label='Previous page']").click();
          await expect((await passagePage(1, 1.1)).marks).toEqual([]);
          await closePdf(true, anchor);
          await expect(searchInput).toHaveValue(query);
          await expect($(".notebook-search")).toHaveAttribute("data-mode", mode);
          const scroll = await browser.execute(() => ({
            atClick: window.__corpiE2E.searchScrollAtClick ?? null,
            afterClose: document.querySelector("#notebook-search-passages")!.scrollTop,
          }));
          record("native-saved-passage-return", { width, height, mode, scroll });
          await expect(scroll.atClick).not.toBeNull();
          await expect(scroll.afterClose).toBe(scroll.atClick);
        }
        await $(uncertain).waitForDisplayed();
        await $(uncertain).click();
        const fallback = await passagePage(3, 1);
        record("native-saved-passage-fallback", fallback);
        await expect(fallback.filename).toBe(fixture.filename);
        await expect(fallback.viewport).toEqual([width, height]);
        await expect(fallback.marks).toEqual([]);
        await expect(fallback.quote?.replace(/\s+/g, " ")).toBe("The periscope record is kept at the northern station.");
        await expect(fallback.controlsReachable).toBe(true);
        await expect(fallback.quoteHeight).toBeLessThan(height / 4);
        await browser.saveScreenshot(path.join(results, `saved-quote-${width}x${height}.png`));
        await closePdf(true, uncertain);
      }
    },
  );

  if (process.env.CORPI_E2E_HISTORICAL_CITATION && nativeViewportChecks) it(
    "opens a seeded saved Note's exact original after replacement and rebuild at both native sizes",
    async () => {
      const fixture = JSON.parse(readFileSync(process.env.CORPI_E2E_HISTORICAL_CITATION!, "utf8")) as {
        notebookId: string; notebookTitle: string; noteId: string; messageId: string; answerId: string; sha256: string; quote: string;
      };
      const switcher = $("#notebook-select");
      await switcher.click();
      await $(`.notebook-option=${fixture.notebookTitle}`).click();
      await expect(switcher).toHaveAttribute("data-notebook-id", fixture.notebookId);
      await openWorkspaceView("Chat");
      const notesToggle = $(".notebook-chat__notes-toggle");
      const draft = "Keep this draft after reading a saved note.";
      await $(draftInput).waitForDisplayed();
      await $(draftInput).setValue(draft);
      const picker = $(".chat-composer__files");
      await picker.waitForDisplayed();
      // A notebook switch can show a temporary "Preparing" label until ready PDFs load.
      const selected = picker.$("li[data-status='ready']");
      await expect(selected).toHaveText("replacement.pdf");
      await expect(picker).toHaveText("replacement.pdf");
      await browser.execute((answerId) => {
        const fetch = window.fetch;
        const copies: { path: string; bytes: number[] }[] = [];
        window.__historicalCitation = { copies, restore: () => { window.fetch = fetch; } };
        window.fetch = async (input, init) => {
          const response = await fetch.call(window, input, init);
          const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href);
          if (url.hostname === "127.0.0.1" && url.pathname.includes(`/answers/${answerId}/citations/`) && url.pathname.endsWith("/pdf") && response.ok) {
            const buffer = await response.clone().arrayBuffer();
            copies.push({ path: url.pathname, bytes: [...new Uint8Array(buffer)] });
          }
          return response;
        };
      }, fixture.answerId);
      try {
        for (const [width, height] of [[680, 600], [1024, 768]]) {
          await resizeNativeViewport(width, height);
          await notesToggle.click();
          await $(`.chat-notes [data-note-id="${fixture.noteId}"]`).click();
          for (const ordinal of [1, 2]) {
            const label = `Open cited PDF ${ordinal}`;
            const selector = `.chat-note .chat-files li:nth-of-type(${ordinal}) button`;
            await $(selector).waitForDisplayed();
            await expect($(selector)).toHaveText(label);
            await browser.execute((opener) => {
              const button = document.querySelector(opener)!;
              button.addEventListener("click", () => {
                window.__corpiE2E.searchScrollAtClick = document.querySelector(".chat-notes__scroll")!.scrollTop;
              }, { capture: true, once: true });
            }, selector);
            await $(selector).click();
            const shown = await passagePage(1, 1);
            record("native-historical-citation", { ordinal, ...shown });
            await expect(shown.filename).toBe("archived-original.pdf");
            await expect(shown.viewport).toEqual([width, height]);
            await expect(shown.controlsReachable).toBe(true);
            if (ordinal === 1) {
              await expect(shown.marks).toHaveLength(1);
              await expect(shown.marks[0].darkPixels).toBeGreaterThan(250);
              await expect(shown.quote).toBeNull();
            } else {
              await expect(shown.marks).toEqual([]);
              await expect(shown.quote).toBe(fixture.quote);
            }
            await browser.saveScreenshot(path.join(results, `note-citation-${ordinal}-${width}x${height}.png`));
            await closePdf(true, selector);
            const after = await browser.execute(() => ({
              scroll: document.querySelector(".chat-notes__scroll")!.scrollTop,
              atClick: window.__corpiE2E.searchScrollAtClick ?? null,
            }));
            record("native-historical-citation-return", { width, height, ordinal, scroll: after });
            await expect(after.atClick).not.toBeNull();
            await expect(after.scroll).toBe(after.atClick);
          }
          await $(".chat-note__return").click();
          await browser.waitUntil(() => browser.execute(id =>
            document.activeElement?.getAttribute("data-message-id") === id, fixture.messageId));
          await expect($(draftInput)).toHaveValue(draft);
          await expect(selected).toHaveText("replacement.pdf");
          await expect(picker).toHaveText("replacement.pdf");
        }
        const reads = await browser.execute(() => window.__historicalCitation!.copies);
        const copies = reads.map(({ bytes, path }) => ({ path, sha256: createHash("sha256").update(Buffer.from(bytes)).digest("hex") }));
        await expect(copies.map(({ path }) => path.split("/").at(-2))).toEqual(["0", "1", "0", "1"]);
        await expect(copies.every(copy => copy.sha256 === fixture.sha256)).toBe(true);
        record("native-historical-citation-exact-bytes", copies);
      } finally {
        await browser.execute(() => window.__historicalCitation?.restore());
      }
    },
  );

  // The external Windows attachment has a separate native-window size check.
  if (nativeViewportChecks) it(
    "keeps Library, Chat and Settings visible and keyboard accessible at both native sizes",
    async () => {
      const navigation = $("#workspace-navigation");
      async function checkLayout(width: number, height: number) {
        await resizeNativeViewport(width, height);
        const layout = await browser.execute(() => {
          const page = document.querySelector(".workspace-page:not([hidden])")!;
          return {
            width: innerWidth, height: innerHeight,
            noHorizontalOverflow: document.documentElement.scrollWidth <= innerWidth && page.scrollWidth <= page.clientWidth,
          };
        });
        record("native-workspace-viewport", layout);
        await expect(layout).toEqual({ width, height, noHorizontalOverflow: true });
        await expect(navigation).toBeDisplayed();
        await expect(navigation.$("button=Library")).toBeDisplayed();
        await expect(navigation.$("button=Chat")).toBeDisplayed();
        await expect(navigation.$("button=Settings")).toBeDisplayed();
        await browser.saveScreenshot(path.join(results, `workspace-${width}x${height}.png`));
      }

      await openWorkspaceView("Library");
      await checkLayout(680, 600);
      const embedded = process.env.CORPI_E2E_PROVIDER === "embedded";
      const waitForFocus = (selector: string, label: string | null = null) => browser.waitUntil(
        () => browser.execute((target, text, checkOutline) => {
          const active = document.activeElement;
          if (!active?.matches(target) || (text !== null && active.textContent?.trim() !== text)) return false;
          if (!checkOutline) return true;
          const outline = getComputedStyle(active);
          return outline.outlineStyle !== "none" && parseFloat(outline.outlineWidth) > 0;
        }, selector, label, !embedded),
        { timeout: 5000, timeoutMsg: `Navigation focus did not move to ${label ?? selector}` },
      );
      await browser.execute(() => document.querySelector<HTMLButtonElement>('#workspace-navigation [data-view="sources"]')!.focus());
      if (embedded) {
        await openWorkspaceView("Chat");
        await openWorkspaceView("Settings");
      } else {
        await browser.keys("Tab");
        await waitForFocus("#workspace-navigation button", "Chat");
        await browser.keys("Enter");
        await expect(navigation.$("button=Chat")).toHaveAttribute("aria-current", "page");
        await browser.keys("Tab");
        await waitForFocus("#workspace-navigation button", "Settings");
        await browser.keys("Enter");
      }
      await expect(navigation.$("button=Settings")).toHaveAttribute("aria-current", "page");
      await browser.saveScreenshot(path.join(results, "workspace-compact-settings.png"));
      await navigation.$("button=Library").click();
      await expect(navigation.$("button=Library")).toHaveAttribute("aria-current", "page");
      record("native-compact-navigation", {
        keyboardCoverage: embedded ? "embedded click" : "native Tab and Enter with visible focus",
      });
      await checkLayout(1024, 768);
    },
  );

  if (nativeViewportChecks) for (const [width, height] of [[680, 600], [1024, 768]]) {
    it(`reopens native Chat with its saved PDF choice at ${width}x${height}`, async () => {
      await resizeNativeViewport(width, height);
      const title = `Chat ${width}x${height}`;
      const draft = `Draft kept at ${width} by ${height}.`;
      const fixture = { filename: `chat-${width}x${height}.pdf`, kind: "search-text", variant: width } as const;
      const notebook = String(await $("#notebook-select").getAttribute("data-notebook-id"));
      const notebookTitle = await $("#notebook-select").getAttribute("title");
      await openWorkspaceView("Chat");
      await $(".notebook-chat__subject").waitForDisplayed();
      await $('.notebook-chat [aria-label="New conversation"]').click();
      await $(".chat-create input").setValue(title);
      await $(".chat-create").$("button=Create conversation").click();
      await expectVisibleChatTitle(title);
      await expect($(".chat-composer__files")).not.toExist();
      await $(draftInput).setValue(draft);
      await importFromChat(fixture);
      await expect($(draftInput)).toHaveValue(draft);

      await $(".chat-composer").$("button=Provider settings").click();
      await expect($("#settings-page-title")).toBeDisplayed();
      await openWorkspaceView("Chat");
      await expect($(draftInput)).toHaveValue(draft);
      if (process.env.CORPI_E2E_NO_READY_PDFS === "1") {
        await expect($('.notebook-chat [aria-label="Send"]')).toBeDisabled();
      }
      await browser.waitUntil(() => browser.execute(() =>
        document.activeElement?.textContent?.trim() === "Provider settings"), {
        timeout: 5000, timeoutMsg: "Returning from Settings did not restore focus to its Chat opener",
      });
      await openWorkspaceView("Library");
      await expect($(".source-list")).toHaveText(expect.stringContaining(fixture.filename));
      await openWorkspaceView("Chat");
      await expect($(draftInput)).toHaveValue(draft);
      await expect($(".notebook-chat__messages")).toHaveText("Start a conversation with your notebook.");
      await checkChatViewport(width, height);
      await browser.saveScreenshot(path.join(results, `chat-${width}x${height}.png`));

      if (width === 1024 && process.env.CORPI_E2E_NO_READY_PDFS === "1") {
        await verifyStaleQuestionSelection(notebook, fixture.filename, draft);
      }

      await browser.refresh();
      await expect($("#core-status")).toHaveText(/Core ready/);
      // The core handshake completes before the UI has read the notebook list.
      await expect($("#notebook-select")).toHaveAttribute("data-notebook-id", /.+/);
      await expect($("#workspace-navigation").$("button=Chat")).toHaveAttribute("aria-current", "page");
      if (await $("#notebook-select").getAttribute("data-notebook-id") !== notebook) {
        await $("#notebook-select").click();
        await $("[role='option']").waitForDisplayed();
        await browser.execute((name) => {
          const option = Array.from(document.querySelectorAll<HTMLElement>("[role='option']"))
            .find(item => item.querySelector("span[dir=auto]")?.textContent === name);
          if (!option) throw new Error("Could not reopen the same native test notebook");
          option.click();
        }, notebookTitle);
        await expect($("#notebook-select")).toHaveAttribute("data-notebook-id", notebook);
      }
      await expect($("#workspace-navigation").$("button=Chat")).toHaveAttribute("aria-current", "page");
      await browser.waitUntil(() => browser.execute((name) => {
        const subject = document.querySelector(".notebook-chat__subject > span");
        const select = document.querySelector<HTMLSelectElement>('[aria-label="Switch conversation"]');
        return subject?.textContent === name || Array.from(select?.options ?? []).some(option => option.text === name);
      }, title), { timeout: 15000, timeoutMsg: "The saved conversation no longer appeared after reload" });
      const switcher = $('.notebook-chat [aria-label="Switch conversation"]');
      if (await switcher.isExisting()) {
        await browser.execute((name) => {
          const select = document.querySelector<HTMLSelectElement>('[aria-label="Switch conversation"]')!;
          const option = Array.from(select.options).find(item => item.text === name);
          if (!option) throw new Error("The saved conversation no longer appeared after reload");
          select.value = option.value;
          select.dispatchEvent(new Event("change", { bubbles: true }));
        }, title);
      }
      await expectVisibleChatTitle(title);
      await expect($(".chat-composer__files")).toHaveText(expect.stringContaining(fixture.filename));
      await expect($$(".chat-composer__files li")).toBeElementsArrayOfSize(1);
      record("native-chat-picker-after-reload", { width, height, title, filename: fixture.filename });
      await openWorkspaceView("Library");
    });
  }
});
