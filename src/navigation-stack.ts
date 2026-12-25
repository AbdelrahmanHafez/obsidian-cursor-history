export interface Selection {
	startLine: number;
	startCol: number;
	endLine: number;
	endCol: number;
}

export interface HistoryEntry {
	filePath: string;
	selection: Selection;
	/** Reading view position, in lines from the top. Unset for editor positions. */
	scroll?: number;
}

const MAX_STACK_SIZE = 200;

export class NavigationStack {
	private stack: HistoryEntry[] = [];
	private index = -1;

	push(entry: HistoryEntry): void {
		// Deduplicate: if current entry is the same file and same line, replace instead
		if (this.index >= 0 && this.index < this.stack.length) {
			const current = this.stack[this.index];
			if (current.filePath === entry.filePath
				&& current.selection.startLine === entry.selection.startLine) {
				this.stack[this.index] = entry;
				return;
			}
		}

		// Discard forward history
		if (this.index < this.stack.length - 1) {
			this.stack = this.stack.slice(0, this.index + 1);
		}

		this.stack.push(entry);
		this.index = this.stack.length - 1;

		// Enforce max size
		if (this.stack.length > MAX_STACK_SIZE) {
			this.stack.shift();
			this.index--;
		}
	}

	replaceCurrent(entry: HistoryEntry): void {
		if (this.index >= 0 && this.index < this.stack.length) {
			this.stack[this.index] = entry;
		}
	}

	getEntries(): readonly HistoryEntry[] {
		return this.stack;
	}

	goTo(entry: HistoryEntry): HistoryEntry | null {
		const index = this.stack.indexOf(entry);
		if (index === -1) return null;
		this.index = index;
		return entry;
	}

	goBack(): HistoryEntry | null {
		if (this.index <= 0) return null;
		this.index--;
		return this.stack[this.index];
	}

	goForward(): HistoryEntry | null {
		if (this.index >= this.stack.length - 1) return null;
		this.index++;
		return this.stack[this.index];
	}
}
