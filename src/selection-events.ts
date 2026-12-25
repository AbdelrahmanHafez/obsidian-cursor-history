import { Transaction } from '@codemirror/state';

const NON_JUMP_EVENTS = ['input', 'delete', 'move', 'select', 'undo', 'redo'];

export function isJumpTransaction(transaction: Transaction): boolean {
	return transaction.annotation(Transaction.userEvent) !== undefined
		&& !isOrdinaryTransaction(transaction);
}

export function isOrdinaryTransaction(transaction: Transaction): boolean {
	return NON_JUMP_EVENTS.some((eventType) => transaction.isUserEvent(eventType));
}
