import { VirtualTerminal } from "./src/terminal.ts";
import { TUI } from "./src/tui.ts";

const terminal = new VirtualTerminal(40, 10);
const tui = new TUI(terminal);

class TestComponent {
  lines = [];
  getHeight() { return this.lines.length; }
  render() { return this.lines; }
  invalidate() {}
}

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

console.log("After initial render:");
console.log("  maxLinesRendered:", tui.maxLinesRendered);
console.log("  fullRedraws:", tui.fullRedraws);

editor.lines = selectorLines;
tui.requestRender();
await terminal.waitForRender();

console.log("After editor -> selector:");
console.log("  maxLinesRendered:", tui.maxLinesRendered);
console.log("  fullRedraws:", tui.fullRedraws);

editor.lines = editorLines;
tui.requestRender();
await terminal.waitForRender();

console.log("After editor -> editorLines:");
console.log("  maxLinesRendered:", tui.maxLinesRendered);
console.log("  fullRedraws:", tui.fullRedraws);

const redrawsBeforeSwitch = tui.fullRedraws;
chat.lines = shortChat;
tui.requestRender();
await terminal.waitForRender();

console.log("After chat -> shortChat:");
console.log("  maxLinesRendered:", tui.maxLinesRendered);
console.log("  fullRedraws:", tui.fullRedraws);
console.log("  redrawsBeforeSwitch:", redrawsBeforeSwitch);
console.log("  fullRedraws increased:", tui.fullRedraws > redrawsBeforeSwitch);

console.log("\nTest result:", tui.fullRedraws > redrawsBeforeSwitch ? "PASS" : "FAIL");
