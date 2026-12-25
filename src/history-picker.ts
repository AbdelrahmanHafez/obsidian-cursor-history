import { App, FuzzySuggestModal } from 'obsidian';
import { HistoryEntry } from './navigation-stack';

export interface HistoryPickerItem {
	entry: HistoryEntry;
	preview: string;
}

export class HistoryPicker extends FuzzySuggestModal<HistoryPickerItem> {
	constructor(
		app: App,
		private items: HistoryPickerItem[],
		private onChoose: (entry: HistoryEntry) => void
	) {
		super(app);
		this.setPlaceholder('Search cursor history');
	}

	getItems(): HistoryPickerItem[] {
		return this.items;
	}

	getItemText({ entry, preview }: HistoryPickerItem): string {
		const location = `${entry.filePath}:${entry.selection.startLine + 1}`;
		return preview ? `${location} | ${preview}` : location;
	}

	onChooseItem({ entry }: HistoryPickerItem): void {
		this.onChoose(entry);
	}
}
