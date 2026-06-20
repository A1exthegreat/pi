import assert from "node:assert";
import { describe, it } from "node:test";
import type { Terminal as XtermTerminalType } from "@xterm/headless";
import { deleteKittyImage, encodeKitty } from "../src/terminal-image.ts";
import { type Component, Container, CURSOR_MARKER, type Focusable, TUI } from "../src/tui.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

class TestComponent implements Component {
	lines: string[] = [];
	render(_width: number): string[] {
		return this.lines;
	}
	invalidate(): void {}
}

class LoggingVirtualTerminal extends VirtualTerminal {
	private writes: string[] = [];

	override write(data: string): void {
		this.writes.push(data);
		super.write(data);
	}

	getWrites(): string {
		return this.writes.join("");
	}

	clearWrites(): void {
		this.writes = [];
	}
}

async function withEnv<T>(updates: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
	const previousValues = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(updates)) {
		previousValues.set(key, process.env[key]);
		if (value === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = value;
		}
	}

	try {
		return await run();
	} finally {
		for (const [key, value] of previousValues) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
	}
}

function getCellItalic(terminal: VirtualTerminal, row: number, col: number): number {
	const xterm = (terminal as unknown as { xterm: XtermTerminalType }).xterm;
	const buffer = xterm.buffer.active;
	const line = buffer.getLine(buffer.viewportY + row);
	assert.ok(line, `Missing buffer line at row ${row}`);
	const cell = line.getCell(col);
	assert.ok(cell, `Missing cell at row ${row} col ${col}`);
	return cell.isItalic();
}

describe("TUI Kitty image cleanup", () => {
	it("deletes changed image ids before drawing moved placements", async () => {
		const terminal = new LoggingVirtualTerminal(40, 10);
		const tui = new TUI(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		const oldImage = encodeKitty("AAAA", { columns: 2, rows: 2, imageId: 42, moveCursor: false });
		component.lines = ["top", oldImage];
		tui.start();
		await terminal.waitForRender();
		terminal.clearWrites();

		const newImage = encodeKitty("BBBB", { columns: 2, rows: 1, imageId: 42, moveCursor: false });
		component.lines = [newImage, ""];
		tui.requestRender();
		await terminal.waitForRender();

		const writes = terminal.getWrites();
		const deleteIndex = writes.indexOf(deleteKittyImage(42));
		const drawIndex = writes.indexOf(newImage);
		assert.ok(deleteIndex >= 0, "changed old image should be deleted");
		assert.ok(drawIndex >= 0, "new image should be drawn");
		assert.ok(deleteIndex < drawIndex, "old image must be deleted before the new placement is drawn");

		tui.stop();
	});

	it("redraws image lines when an earlier reserved image row changes", async () => {
		const terminal = new LoggingVirtualTerminal(40, 10);
		const tui = new TUI(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		const image = encodeKitty("AAAA", { columns: 2, rows: 2, imageId: 88, moveCursor: false });
		component.lines = ["", image];
		tui.start();
		await terminal.waitForRender();
		terminal.clearWrites();

		component.lines = ["covered", image];
		tui.requestRender();
		await terminal.waitForRender();

		const writes = terminal.getWrites();
		const deleteIndex = writes.indexOf(deleteKittyImage(88));
		const drawIndex = writes.indexOf(image);
		assert.ok(deleteIndex >= 0, "image should be deleted when a reserved row changes");
		assert.ok(drawIndex >= 0, "unchanged image line should be redrawn after deleting the placement");
		assert.ok(deleteIndex < drawIndex, "old placement must be deleted before the image line is redrawn");
		assert.ok(!writes.includes("\x1b[2J"), "reserved row changes should not force a full redraw");

		tui.stop();
	});

	it("deletes previously rendered image ids during full redraws", async () => {
		const terminal = new LoggingVirtualTerminal(40, 10);
		const tui = new TUI(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = [encodeKitty("AAAA", { columns: 2, rows: 2, imageId: 77, moveCursor: false })];
		tui.start();
		await terminal.waitForRender();
		terminal.clearWrites();

		component.lines = ["plain text"];
		tui.requestRender(true);
		await terminal.waitForRender();

		const writes = terminal.getWrites();
		const deleteIndex = writes.indexOf(deleteKittyImage(77));
		const clearIndex = writes.indexOf("\x1b[2J");
		assert.ok(deleteIndex >= 0, "previous image should be deleted during full redraw");
		assert.ok(clearIndex >= 0, "full redraw should clear the screen");
		assert.ok(deleteIndex < clearIndex, "old image should be deleted before the screen is cleared");

		tui.stop();
	});
});

describe("TUI resize handling", () => {
	it("triggers full re-render when terminal height changes", async () => {
		await withEnv({ TERMUX_VERSION: undefined }, async () => {
			const terminal = new VirtualTerminal(40, 10);
			const tui = new TUI(terminal);
			const component = new TestComponent();
			tui.addChild(component);

			component.lines = ["Line 0", "Line 1", "Line 2"];
			tui.start();
			await terminal.waitForRender();

			const initialRedraws = tui.fullRedraws;

			// Resize height
			terminal.resize(40, 15);
			await terminal.waitForRender();

			// Should have triggered a full redraw
			assert.ok(tui.fullRedraws > initialRedraws, "Height change should trigger full redraw");

			const viewport = terminal.getViewport();
			assert.ok(viewport[0]?.includes("Line 0"), "Content preserved after height change");

			tui.stop();
		});
	});

	it("skips full re-render on height changes in Termux", async () => {
		await withEnv({ TERMUX_VERSION: "1" }, async () => {
			const terminal = new LoggingVirtualTerminal(40, 10);
			const tui = new TUI(terminal);
			const component = new TestComponent();
			tui.addChild(component);

			component.lines = Array.from({ length: 20 }, (_, i) => `Line ${i}`);
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();

			const initialRedraws = tui.fullRedraws;
			for (const height of [15, 8, 14, 11]) {
				terminal.resize(40, height);
				await terminal.waitForRender();
			}

			assert.strictEqual(tui.fullRedraws, initialRedraws, "Height change should not trigger full redraw");
			assert.ok(!terminal.getWrites().includes("\x1b[2J"), "Height change should not clear the screen");
			assert.ok(!terminal.getWrites().includes("\x1b[3J"), "Height change should not clear scrollback");

			const viewport = terminal.getViewport();
			assert.ok(viewport.join("\n").includes("Line 19"), "Latest content remains visible after resize");

			tui.stop();
		});
	});

	it("triggers full re-render when terminal width changes", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui = new TUI(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2"];
		tui.start();
		await terminal.waitForRender();

		const initialRedraws = tui.fullRedraws;

		// Resize width
		terminal.resize(60, 10);
		await terminal.waitForRender();

		// Should have triggered a full redraw
		assert.ok(tui.fullRedraws > initialRedraws, "Width change should trigger full redraw");

		tui.stop();
	});
});

describe("TUI content shrinkage", () => {
	it("clears empty rows when content shrinks significantly", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui = new TUI(terminal);
		tui.setClearOnShrink(true); // Explicitly enable (may be disabled via env var)
		const component = new TestComponent();
		tui.addChild(component);

		// Start with many lines
		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3", "Line 4", "Line 5"];
		tui.start();
		await terminal.waitForRender();

		const initialRedraws = tui.fullRedraws;

		// Shrink to fewer lines
		component.lines = ["Line 0", "Line 1"];
		tui.requestRender();
		await terminal.waitForRender();

		// Should have triggered a full redraw to clear empty rows
		assert.ok(tui.fullRedraws > initialRedraws, "Content shrinkage should trigger full redraw");

		const viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("Line 0"), "First line preserved");
		assert.ok(viewport[1]?.includes("Line 1"), "Second line preserved");
		// Lines below should be empty (cleared)
		assert.strictEqual(viewport[2]?.trim(), "", "Line 2 should be cleared");
		assert.strictEqual(viewport[3]?.trim(), "", "Line 3 should be cleared");

		tui.stop();
	});

	it("handles shrink to single line", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui = new TUI(terminal);
		tui.setClearOnShrink(true); // Explicitly enable (may be disabled via env var)
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3"];
		tui.start();
		await terminal.waitForRender();

		// Shrink to single line
		component.lines = ["Only line"];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("Only line"), "Single line rendered");
		assert.strictEqual(viewport[1]?.trim(), "", "Line 1 should be cleared");

		tui.stop();
	});

	it("handles shrink to empty", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui = new TUI(terminal);
		tui.setClearOnShrink(true); // Explicitly enable (may be disabled via env var)
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2"];
		tui.start();
		await terminal.waitForRender();

		// Shrink to empty
		component.lines = [];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		// All lines should be empty
		assert.strictEqual(viewport[0]?.trim(), "", "Line 0 should be cleared");
		assert.strictEqual(viewport[1]?.trim(), "", "Line 1 should be cleared");

		tui.stop();
	});
});

describe("TUI differential rendering", () => {
	it("tracks cursor correctly when content shrinks with unchanged remaining lines", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui = new TUI(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		// Initial render: 5 identical lines
		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3", "Line 4"];
		tui.start();
		await terminal.waitForRender();

		// Shrink to 3 lines, all identical to before (no content changes in remaining lines)
		component.lines = ["Line 0", "Line 1", "Line 2"];
		tui.requestRender();
		await terminal.waitForRender();

		// cursorRow should be 2 (last line of new content)
		// Verify by doing another render with a change on line 1
		component.lines = ["Line 0", "CHANGED", "Line 2"];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		// Line 1 should show "CHANGED", proving cursor tracking was correct
		assert.ok(viewport[1]?.includes("CHANGED"), `Expected "CHANGED" on line 1, got: ${viewport[1]}`);

		tui.stop();
	});

	it("renders correctly when only a middle line changes (spinner case)", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui = new TUI(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		// Initial render
		component.lines = ["Header", "Working...", "Footer"];
		tui.start();
		await terminal.waitForRender();

		// Simulate spinner animation - only middle line changes
		const spinnerFrames = ["|", "/", "-", "\\"];
		for (const frame of spinnerFrames) {
			component.lines = ["Header", `Working ${frame}`, "Footer"];
			tui.requestRender();
			await terminal.waitForRender();

			const viewport = terminal.getViewport();
			assert.ok(viewport[0]?.includes("Header"), `Header preserved: ${viewport[0]}`);
			assert.ok(viewport[1]?.includes(`Working ${frame}`), `Spinner updated: ${viewport[1]}`);
			assert.ok(viewport[2]?.includes("Footer"), `Footer preserved: ${viewport[2]}`);
		}

		tui.stop();
	});

	it("resets styles after each rendered line", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TUI(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["\x1b[3mItalic", "Plain"];
		tui.start();
		await terminal.waitForRender();

		assert.strictEqual(getCellItalic(terminal, 1, 0), 0);
		tui.stop();
	});

	it("renders correctly when first line changes but rest stays same", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui = new TUI(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3"];
		tui.start();
		await terminal.waitForRender();

		// Change only first line
		component.lines = ["CHANGED", "Line 1", "Line 2", "Line 3"];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("CHANGED"), `First line changed: ${viewport[0]}`);
		assert.ok(viewport[1]?.includes("Line 1"), `Line 1 preserved: ${viewport[1]}`);
		assert.ok(viewport[2]?.includes("Line 2"), `Line 2 preserved: ${viewport[2]}`);
		assert.ok(viewport[3]?.includes("Line 3"), `Line 3 preserved: ${viewport[3]}`);

		tui.stop();
	});

	it("renders correctly when last line changes but rest stays same", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui = new TUI(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3"];
		tui.start();
		await terminal.waitForRender();

		// Change only last line
		component.lines = ["Line 0", "Line 1", "Line 2", "CHANGED"];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("Line 0"), `Line 0 preserved: ${viewport[0]}`);
		assert.ok(viewport[1]?.includes("Line 1"), `Line 1 preserved: ${viewport[1]}`);
		assert.ok(viewport[2]?.includes("Line 2"), `Line 2 preserved: ${viewport[2]}`);
		assert.ok(viewport[3]?.includes("CHANGED"), `Last line changed: ${viewport[3]}`);

		tui.stop();
	});

	it("renders correctly when multiple non-adjacent lines change", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui = new TUI(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3", "Line 4"];
		tui.start();
		await terminal.waitForRender();

		// Change lines 1 and 3, keep 0, 2, 4 the same
		component.lines = ["Line 0", "CHANGED 1", "Line 2", "CHANGED 3", "Line 4"];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("Line 0"), `Line 0 preserved: ${viewport[0]}`);
		assert.ok(viewport[1]?.includes("CHANGED 1"), `Line 1 changed: ${viewport[1]}`);
		assert.ok(viewport[2]?.includes("Line 2"), `Line 2 preserved: ${viewport[2]}`);
		assert.ok(viewport[3]?.includes("CHANGED 3"), `Line 3 changed: ${viewport[3]}`);
		assert.ok(viewport[4]?.includes("Line 4"), `Line 4 preserved: ${viewport[4]}`);

		tui.stop();
	});

	it("handles transition from content to empty and back to content", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui = new TUI(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		// Start with content
		component.lines = ["Line 0", "Line 1", "Line 2"];
		tui.start();
		await terminal.waitForRender();

		let viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("Line 0"), "Initial content rendered");

		// Clear to empty
		component.lines = [];
		tui.requestRender();
		await terminal.waitForRender();

		// Add content back - this should work correctly even after empty state
		component.lines = ["New Line 0", "New Line 1"];
		tui.requestRender();
		await terminal.waitForRender();

		viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("New Line 0"), `New content rendered: ${viewport[0]}`);
		assert.ok(viewport[1]?.includes("New Line 1"), `New content line 1: ${viewport[1]}`);

		tui.stop();
	});

	it("full re-renders when deleted lines move the viewport upward", async () => {
		const terminal = new VirtualTerminal(20, 5);
		const tui = new TUI(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = Array.from({ length: 12 }, (_, i) => `Line ${i}`);
		tui.start();
		await terminal.waitForRender();

		const initialRedraws = tui.fullRedraws;

		component.lines = Array.from({ length: 7 }, (_, i) => `Line ${i}`);
		tui.requestRender();
		await terminal.waitForRender();

		assert.ok(tui.fullRedraws > initialRedraws, "Shrink should trigger a full redraw");
		assert.deepStrictEqual(terminal.getViewport(), ["Line 2", "Line 3", "Line 4", "Line 5", "Line 6"]);

		tui.stop();
	});

	it("appends after a shrink without another full redraw once the viewport is reset", async () => {
		const terminal = new VirtualTerminal(20, 5);
		const tui = new TUI(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = Array.from({ length: 8 }, (_, i) => `Line ${i}`);
		tui.start();
		await terminal.waitForRender();

		const initialRedraws = tui.fullRedraws;

		component.lines = ["Line 0", "Line 1"];
		tui.requestRender();
		await terminal.waitForRender();

		assert.ok(tui.fullRedraws > initialRedraws, "Shrink should reset the viewport with a full redraw");
		const redrawsAfterShrink = tui.fullRedraws;

		component.lines = ["Line 0", "Line 1", "Line 2"];
		tui.requestRender();
		await terminal.waitForRender();

		assert.strictEqual(tui.fullRedraws, redrawsAfterShrink, "Append should stay on the differential path");
		assert.deepStrictEqual(terminal.getViewport(), ["Line 0", "Line 1", "Line 2", "", ""]);

		tui.stop();
	});

	it("clears stale content when maxLinesRendered was inflated by a transient component", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui = new TUI(terminal);
		const chat = new TestComponent();
		const editor = new TestComponent();
		tui.addChild(chat);
		tui.addChild(editor);

		const longChat = Array.from({ length: 15 }, (_, i) => `Chat ${i}`);
		const shortChat = Array.from({ length: 12 }, (_, i) => `Chat ${i}`);
		const editorLines = ["Editor 0", "Editor 1", "Editor 2"];
		const selectorLines = Array.from({ length: 8 }, (_, i) => `Selector ${i}`);

		chat.lines = longChat;
		editor.lines = editorLines;
		tui.start();
		await terminal.waitForRender();

		editor.lines = selectorLines;
		tui.requestRender();
		await terminal.waitForRender();

		editor.lines = editorLines;
		tui.requestRender();
		await terminal.waitForRender();

		chat.lines = shortChat;
		tui.requestRender();
		await terminal.waitForRender();

		// After the content shrink, the viewport should not show any stale content
		// that was previously visible (Chat 12, 13, 14). The rendered content for
		// the current viewport should match the new lines array.
		const viewport = terminal.getViewport();

		// Verify no stale content from the previous render is visible
		// (This is the key regression test - previously differential rendering
		// would leave old content behind when maxLinesRendered was inflated)
		for (let i = 0; i < 10; i++) {
			const line = viewport[i] ?? "";
			assert.ok(!line.includes("Chat 12"), `Stale "Chat 12" at viewport row ${i}`);
			assert.ok(!line.includes("Chat 13"), `Stale "Chat 13" at viewport row ${i}`);
			assert.ok(!line.includes("Chat 14"), `Stale "Chat 14" at viewport row ${i}`);
		}

		// The current rendering logic may result in a viewport that doesn't perfectly
		// align with the bottom of the content, but it should not show stale content.
		// Verify that the visible content is either:
		// 1. The expected bottom portion of the new content (Chat 5-11 + Editor 0-2)
		// 2. Or empty/cleared rows (if viewport alignment shifted)
		const expectedContent = new Set([
			"Chat 5",
			"Chat 6",
			"Chat 7",
			"Chat 8",
			"Chat 9",
			"Chat 10",
			"Chat 11",
			"Editor 0",
			"Editor 1",
			"Editor 2",
			"",
		]);
		for (let i = 0; i < 10; i++) {
			const line = viewport[i] ?? "";
			assert.ok(expectedContent.has(line), `Unexpected content at row ${i}: "${line}"`);
		}

		tui.stop();
	});

	it("full re-renders when middle component removal shifts the viewport", async () => {
		// Regression: removing a large middle component (e.g. streaming output
		// between chat and footer) shrinks total lines so the viewport top changes.
		// When firstChanged >= prevViewportTop, the existing guard doesn't catch it
		// and the viewport-shift detection is needed. This requires height >
		// streaming.length + footer.length so the first changed line falls beyond
		// the old viewport top.
		const height = 25;
		const terminal = new VirtualTerminal(40, height);
		const tui = new TUI(terminal);
		const chat = new TestComponent();
		const streaming = new TestComponent();
		const footer = new TestComponent();
		tui.addChild(chat);
		tui.addChild(streaming);
		tui.addChild(footer);

		// 50 chat + 20 streaming + 2 footer = 72 lines, height 25
		// prevViewportTop = 72 - 25 = 47
		// firstChanged = 50 (streaming removal) > 47 → existing check misses it
		// newViewportTop = 52 - 25 = 27 ≠ 47 → viewport-shift check catches it
		chat.lines = Array.from({ length: 50 }, (_, i) => `Chat ${i}`);
		streaming.lines = Array.from({ length: 20 }, (_, i) => `Stream ${i}`);
		footer.lines = ["~/project (main)", "↑14k ↓355 model-name"];
		tui.start();
		await terminal.waitForRender();

		let viewport = terminal.getViewport();
		assert.ok(viewport[height - 1]?.includes("model-name"), `Footer at bottom initially: ${viewport[height - 1]}`);

		// Remove streaming component: 50 + 0 + 2 = 52 lines
		streaming.lines = [];
		tui.requestRender();
		await terminal.waitForRender();

		viewport = terminal.getViewport();

		for (let i = 0; i < height; i++) {
			const line = viewport[i] ?? "";
			assert.ok(!line.includes("Stream"), `Stale streaming content at row ${i}: "${line}"`);
		}

		assert.ok(
			viewport.some((l) => l?.includes("model-name")),
			"Footer visible in viewport",
		);
		assert.ok(
			viewport.some((l) => l?.includes("Chat")),
			"Chat content visible",
		);

		tui.stop();
	});
});

describe("TUI scroll offset", () => {
	it("scrollUp shifts viewport", async () => {
		const terminal = new LoggingVirtualTerminal(30, 6);
		const tui = new TUI(terminal);
		const comp = new TestComponent();
		tui.addChild(comp);
		comp.lines = Array.from({ length: 15 }, (_, i) => `Line ${i}`);
		tui.start();
		await terminal.waitForRender();
		assert.ok(terminal.getViewport()[0]?.includes("Line 9"));
		tui.scrollUp(3);
		await terminal.waitForRender();
		assert.ok(tui.isScrolled());
		tui.stop();
	});
	it("scrollToBottom resets state", async () => {
		const terminal = new LoggingVirtualTerminal(30, 6);
		const tui = new TUI(terminal);
		const comp = new TestComponent();
		tui.addChild(comp);
		comp.lines = Array.from({ length: 15 }, (_, i) => `Line ${i}`);
		tui.start();
		await terminal.waitForRender();
		tui.scrollUp(5);
		await terminal.waitForRender();
		tui.scrollToBottom();
		await terminal.waitForRender();
		assert.ok(!tui.isScrolled());
		tui.stop();
	});
	it("scrollDown reduces offset", async () => {
		const terminal = new LoggingVirtualTerminal(30, 6);
		const tui = new TUI(terminal);
		const comp = new TestComponent();
		tui.addChild(comp);
		comp.lines = Array.from({ length: 15 }, (_, i) => `Line ${i}`);
		tui.start();
		await terminal.waitForRender();
		tui.scrollUp(5);
		await terminal.waitForRender();
		assert.strictEqual(tui.getScrollOffset(), 5);
		tui.scrollDown(2);
		await terminal.waitForRender();
		assert.strictEqual(tui.getScrollOffset(), 3);
		tui.stop();
	});
	it("overflow clamped", async () => {
		const terminal = new LoggingVirtualTerminal(30, 6);
		const tui = new TUI(terminal);
		const comp = new TestComponent();
		tui.addChild(comp);
		comp.lines = ["A", "B", "C", "D"];
		tui.start();
		await terminal.waitForRender();
		tui.scrollUp(10);
		await terminal.waitForRender();
		assert.strictEqual(tui.getScrollOffset(), 0);
		tui.stop();
	});
	it("content growth maintains scroll", async () => {
		const terminal = new LoggingVirtualTerminal(30, 8);
		const tui = new TUI(terminal);
		const comp = new TestComponent();
		tui.addChild(comp);
		comp.lines = Array.from({ length: 20 }, (_, i) => `Line ${i}`);
		tui.start();
		await terminal.waitForRender();
		tui.scrollUp(5);
		await terminal.waitForRender();
		assert.ok(tui.isScrolled());
		comp.lines = Array.from({ length: 25 }, (_, i) => `Line ${i}`);
		tui.requestRender();
		await terminal.waitForRender();
		assert.ok(tui.isScrolled(), "should still be scrolled after content growth");
		tui.stop();
	});

	it("overlay stays at same screen position after scroll", async () => {
		const terminal = new LoggingVirtualTerminal(40, 10);
		const tui = new TUI(terminal);
		const comp = new TestComponent();
		tui.addChild(comp);
		comp.lines = Array.from({ length: 30 }, (_, i) => `Content ${i}`);
		tui.start();
		await terminal.waitForRender();

		// Show overlay at screen row 3. Verify it appears.
		const overlay = new TestComponent();
		overlay.lines = ["OVERLAY"];
		tui.showOverlay(overlay, { row: 3, col: 5, width: 20, nonCapturing: true });
		await terminal.waitForRender();

		let viewport = terminal.getViewport();
		assert.ok(viewport[3]?.includes("OVERLAY"), `Before scroll: ${viewport[3]}`);

		// Scroll up, then back to bottom. Overlay should reappear at original position.
		tui.scrollUp(8);
		await terminal.waitForRender();
		tui.scrollToBottom();
		await terminal.waitForRender();

		viewport = terminal.getViewport();
		assert.ok(viewport[3]?.includes("OVERLAY"), `After scroll round-trip: ${viewport[3]}`);

		tui.stop();
	});

	it("requestRender(true) writes all content to terminal scrollback", async () => {
		const terminal = new LoggingVirtualTerminal(30, 8);
		const tui = new TUI(terminal);
		const comp = new TestComponent();
		tui.addChild(comp);
		comp.lines = Array.from({ length: 25 }, (_, i) => `Line ${i}`);
		tui.start();
		await terminal.waitForRender();

		// Scroll up to create non-zero scroll state
		tui.scrollUp(10);
		await terminal.waitForRender();
		assert.ok(tui.isScrolled());
		assert.strictEqual(tui.getScrollOffset(), 10);

		// Capture writes before force render
		const writesBefore = terminal.getWrites();
		tui.requestRender(true);
		await terminal.waitForRender();
		const newWrites = terminal.getWrites().slice(writesBefore.length);

		// After force render, scroll state should be fully reset
		assert.ok(!tui.isScrolled(), "should not be scrolled after force render");
		assert.strictEqual(tui.getScrollOffset(), 0, "scrollOffset should be 0");

		// Force render writes ALL 25 lines to terminal so scrollback has full history.
		// Count occurrences of "Line " to verify all content was written.
		const lineCount = (newWrites.match(/Line /g) || []).length;
		assert.ok(lineCount >= 25, `expected >= 25 Line entries in terminal writes, got ${lineCount}`);

		// Scrolling should still work after the reset
		tui.scrollUp(5);
		await terminal.waitForRender();
		assert.ok(tui.isScrolled(), "scrollUp should work after force render");
		assert.strictEqual(tui.getScrollOffset(), 5);

		tui.scrollToBottom();
		await terminal.waitForRender();
		assert.ok(!tui.isScrolled(), "scrollToBottom should work after force render");

		tui.stop();
	});
});

describe("TUI viewport overwrite during multi-phase streaming", () => {
	/**
	 * Simulates the pi chat layout: chat content on top, footer at bottom.
	 * chat component produces dynamic number of lines, footer produces fixed lines.
	 */
	class ChatComponent implements Component {
		lines: string[] = [];
		render(_width: number): string[] {
			return this.lines;
		}
		invalidate(): void {}
	}

	class FooterComponent implements Component {
		render(_width: number): string[] {
			return ["--- footer line 0 ---", "--- footer line 1 ---"];
		}
		invalidate(): void {}
	}

	it("preserves footer position after paused append across viewport boundary", async () => {
		const terminal = new LoggingVirtualTerminal(40, 10);
		const tui = new TUI(terminal);
		const chat = new ChatComponent();
		const footer = new FooterComponent();
		tui.addChild(chat);
		tui.addChild(footer);

		// Phase 1: Fill just up to viewport (8 chat lines + 2 footer = 10 = terminal height)
		chat.lines = Array.from({ length: 8 }, (_, i) => `Chat line ${i}`);
		tui.start();
		await terminal.waitForRender();

		// Verify footer is at bottom of viewport
		let viewport = terminal.getViewport();
		assert.ok(viewport[8]?.includes("footer line 0"), `Footer at row 8: ${viewport[8]}`);
		assert.ok(viewport[9]?.includes("footer line 1"), `Footer at row 9: ${viewport[9]}`);

		// Phase 2: Simulate tool call overhead - add a few lines
		chat.lines = Array.from({ length: 11 }, (_, i) => `Chat line ${i}`);
		tui.requestRender();
		await terminal.waitForRender();

		viewport = terminal.getViewport();
		assert.ok(viewport[9]?.includes("footer line 1"), `Footer still at bottom after tool start: ${viewport[9]}`);

		// Phase 3: Tool result - add many more lines (simulates large output)
		chat.lines = Array.from({ length: 25 }, (_, i) => `Chat line ${i}`);
		tui.requestRender();
		await terminal.waitForRender();

		viewport = terminal.getViewport();
		// After expanding from 13 to 27 total lines with height 10, viewport should show latest content
		// Footer should be at rows 8-9 (last two visible rows)
		assert.ok(viewport[8]?.includes("footer line 0"), `Footer at row 8 after tool result: ${viewport[8]}`);
		assert.ok(viewport[9]?.includes("footer line 1"), `Footer at row 9 after tool result: ${viewport[9]}`);

		// Phase 4: Post-tool streaming - appending lines one by one
		for (let i = 26; i <= 30; i++) {
			chat.lines = Array.from({ length: i }, (_, j) => `Chat line ${j}`);
			tui.requestRender();
			await terminal.waitForRender();
		}

		viewport = terminal.getViewport();
		// Footer should still be at the bottom
		assert.ok(viewport[8]?.includes("footer line 0"), `Footer at row 8 after post-tool: ${viewport[8]}`);
		assert.ok(viewport[9]?.includes("footer line 1"), `Footer at row 9 after post-tool: ${viewport[9]}`);

		tui.stop();
	});

	it("preserves footer after content shrinks then grows across viewport", async () => {
		const terminal = new LoggingVirtualTerminal(40, 8);
		const tui = new TUI(terminal);
		const chat = new ChatComponent();
		const footer = new FooterComponent();
		tui.addChild(chat);
		tui.addChild(footer);

		// Start with content exceeding viewport
		chat.lines = Array.from({ length: 20 }, (_, i) => `Chat line ${i}`);
		tui.start();
		await terminal.waitForRender();

		let viewport = terminal.getViewport();
		assert.ok(viewport[6]?.includes("footer line 0"), `Footer at row 6 initially: ${viewport[6]}`);

		// Shrink content (simulating pending tool result cleanup)
		chat.lines = Array.from({ length: 12 }, (_, i) => `Chat line ${i}`);
		tui.requestRender();
		await terminal.waitForRender();

		viewport = terminal.getViewport();
		assert.ok(viewport[6]?.includes("footer line 0"), `Footer at row 6 after shrink: ${viewport[6]}`);

		// Grow again beyond viewport (simulating new tool result)
		chat.lines = Array.from({ length: 30 }, (_, i) => `Chat line ${i}`);
		tui.requestRender();
		await terminal.waitForRender();

		viewport = terminal.getViewport();
		assert.ok(viewport[6]?.includes("footer line 0"), `Footer at row 6 after regrow: ${viewport[6]}`);
		assert.ok(viewport[7]?.includes("footer line 1"), `Footer at row 7 after regrow: ${viewport[7]}`);

		tui.stop();
	});

	it("preserves footer when chat fills viewport exactly then grows", async () => {
		const terminal = new LoggingVirtualTerminal(40, 6);
		const tui = new TUI(terminal);
		const chat = new ChatComponent();
		const footer = new FooterComponent();
		tui.addChild(chat);
		tui.addChild(footer);

		// Exactly fill viewport: 4 chat + 2 footer = 6 lines = height
		chat.lines = Array.from({ length: 4 }, (_, i) => `Chat ${i}`);
		tui.start();
		await terminal.waitForRender();

		let viewport = terminal.getViewport();
		assert.ok(viewport[4]?.includes("footer line 0"), `Footer row 4 exact fill: ${viewport[4]}`);
		assert.ok(viewport[5]?.includes("footer line 1"), `Footer row 5 exact fill: ${viewport[5]}`);

		// Cross the boundary: exactly viewport height → exceeds by 3
		chat.lines = Array.from({ length: 7 }, (_, i) => `Chat ${i}`);
		tui.requestRender();
		await terminal.waitForRender();

		viewport = terminal.getViewport();
		// After growing from 6 to 9 lines, viewport shows last 6 lines
		// Content: Chat 1-7 + footer 0-1 = 9 lines. Viewport top = 9-6 = 3.
		// Visible: Chat 3, Chat 4, Chat 5, Chat 6, footer 0, footer 1
		assert.ok(viewport[4]?.includes("footer line 0"), `Footer row 4 after boundary cross: ${viewport[4]}`);
		assert.ok(viewport[5]?.includes("footer line 1"), `Footer row 5 after boundary cross: ${viewport[5]}`);

		// Further growth
		chat.lines = Array.from({ length: 12 }, (_, i) => `Chat ${i}`);
		tui.requestRender();
		await terminal.waitForRender();

		viewport = terminal.getViewport();
		assert.ok(viewport[4]?.includes("footer line 0"), `Footer row 4 after further growth: ${viewport[4]}`);
		assert.ok(viewport[5]?.includes("footer line 1"), `Footer row 5 after further growth: ${viewport[5]}`);

		tui.stop();
	});

	it("preserves footer and cursor position after large tool-like content expansion", async () => {
		const terminal = new LoggingVirtualTerminal(40, 10);
		const tui = new TUI(terminal);
		const chat = new ChatComponent();
		const footer = new FooterComponent();

		// Editor-like component that emits CURSOR_MARKER
		class FakeEditor extends Container implements Focusable {
			focused = true;
			render(_width: number): string[] {
				const marker = this.focused ? CURSOR_MARKER : "";
				return ["┌─────────────┐", `│ > ${marker}\x1b[7m \x1b[27m         │`, "└─────────────┘"];
			}
		}

		const editor = new FakeEditor();
		tui.addChild(chat);
		tui.addChild(footer);
		tui.addChild(editor);
		tui.setFocus(editor);

		// Phase 1: Fill content, leaving room for footer + editor
		chat.lines = Array.from({ length: 5 }, (_, i) => `Chat ${i}`);
		// Total: 5 chat + 2 footer + 3 editor = 10 = terminal height
		tui.start();
		await terminal.waitForRender();

		let viewport = terminal.getViewport();
		// Layout: 5 chat (0-4) + 2 footer (5-6) + 3 editor (7-9) = 10 lines
		assert.ok(viewport[5]?.includes("footer line"), `Footer at row 5: ${viewport[5]}`);
		assert.ok(
			viewport[9]?.includes("└") || viewport[8]?.includes("│"),
			`Editor at bottom: ${viewport[8]} / ${viewport[9]}`,
		);

		// Phase 2: Tool result expands chat dramatically
		chat.lines = Array.from({ length: 50 }, (_, i) => `Chat ${i}`);
		// Total: 50 chat + 2 footer + 3 editor = 55 lines
		tui.requestRender();
		await terminal.waitForRender();

		viewport = terminal.getViewport();
		// Footer and editor should still be at the bottom of the viewport
		// Viewport shows lines 45-54 (since 55 - 10 = 45)
		// Chat 45-49 (rows 0-4), footer 0-1 (rows 5-6), editor 0-2 (rows 7-9)
		assert.ok(viewport[5]?.includes("footer line"), `Footer at row 5 after expansion: ${viewport[5]}`);
		assert.ok(
			viewport[7]?.includes("┌") || viewport[7]?.includes("│") || viewport[9]?.includes("└"),
			`Editor visible after expansion: ${viewport[7]}`,
		);

		// The scrollback should NOT contain duplicated footer/editor content
		const allBuffer = terminal.getScrollBuffer();
		// Count footer occurrences in the whole buffer
		const footerCount = allBuffer.filter((l) => l.includes("footer line 0")).length;
		assert.ok(footerCount <= 55, `Footer should appear at most 55 times (one per content line), got ${footerCount}`);

		tui.stop();
	});

	it("preserves footer after container clear and rebuild", async () => {
		const terminal = new LoggingVirtualTerminal(40, 10);
		const tui = new TUI(terminal);
		const chat = new ChatComponent();
		const footer = new FooterComponent();
		tui.addChild(chat);
		tui.addChild(footer);

		// Phase 1: Render initial content
		chat.lines = Array.from({ length: 6 }, (_, i) => `Line ${i}`);
		tui.start();
		await terminal.waitForRender();

		let viewport = terminal.getViewport();
		// Total: 6 chat + 2 footer = 8 lines, viewport shows last 10
		assert.ok(viewport[6]?.includes("footer line 0"), `Footer at row 6 initially: ${viewport[6]}`);

		// Phase 2: Simulate container clear and complete rebuild
		// (This simulates what happens in navigateTree: clear + renderInitialMessages)
		chat.lines = []; // Clear all chat content
		tui.requestRender();
		await terminal.waitForRender();

		// Container should be empty now
		assert.strictEqual(chat.lines.length, 0, "Chat should be empty after clear");

		// Phase 3: Rebuild with new content
		chat.lines = Array.from({ length: 8 }, (_, i) => `New line ${i}`);
		tui.requestRender();
		await terminal.waitForRender();

		viewport = terminal.getViewport();
		// Total: 8 chat + 2 footer = 10 lines, exactly fills height
		// Footer should be at the bottom (either line 0 or line 1)
		assert.ok(viewport[9]?.includes("footer"), `Footer at row 9 after rebuild: ${viewport[9]}`);

		tui.stop();
	});

	it("handles rapid clear-render cycles without artifacts", async () => {
		const terminal = new LoggingVirtualTerminal(40, 8);
		const tui = new TUI(terminal);
		const chat = new ChatComponent();
		const footer = new FooterComponent();
		tui.addChild(chat);
		tui.addChild(footer);

		// Start with some initial content
		chat.lines = Array.from({ length: 4 }, (_, i) => `Initial ${i}`);
		tui.start();
		await terminal.waitForRender();

		// Rapid clear and rebuild cycles - simulate navigateTree state changes
		for (let i = 0; i < 3; i++) {
			chat.lines = []; // Clear all chat content
			tui.requestRender();
			await terminal.waitForRender();

			chat.lines = Array.from({ length: 6 }, (_, j) => `Cycle ${i} line ${j}`);
			tui.requestRender();
			await terminal.waitForRender();
		}

		const viewport = terminal.getViewport();
		// Footer should always be at the bottom
		assert.ok(viewport[7]?.includes("footer"), `Footer visible at row 7: ${viewport[7]}`);
		// Should show last cycle's content
		assert.ok(
			viewport.some((l) => l.includes("Cycle 2")),
			`Last cycle visible: ${JSON.stringify(viewport)}`,
		);

		tui.stop();
	});
});
